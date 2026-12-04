const query = new URLSearchParams(location.search);
const repo = query.get('repo'),
  branch = query.get('branch') || '',
  original = query.get('path') || '';
let base = query.get('ref') || 'main',
  path = original,
  isNew = query.get('new') === '1',
  editor,
  ready = false,
  dirty = false,
  writable = false,
  generation = 0,
  room,
  lastMembers = '',
  lastCommit = '';
const $ = (id) => document.getElementById(id),
  state = $('state'),
  workspace = $('workspace'),
  dialog = $('commit-dialog');
const rootUrl = '/api/repos/' + encodeURIComponent(repo);
const repoLink = () =>
  '/#/repos/' +
  encodeURIComponent(repo) +
  '?' +
  new URLSearchParams({ branch: branch || base, ...(isNew ? {} : { path }) });
function notice(text, error = false) {
  state.textContent = text;
  state.classList.toggle('error', error);
}
async function get(url, options) {
  const reply = await fetch(url, options);
  if (!reply.ok) {
    let data;
    try {
      data = await reply.json();
    } catch {}
    throw Object.assign(Error(data?.error || '请求失败（' + reply.status + '）。'), { status: reply.status });
  }
  return reply;
}
function dialogOpen() {
  if (!writable || !ready || dialog.open) return;
  $('target').value = path;
  $('target').readOnly = !isNew;
  $('message').value = (isNew ? '新建 ' : '更新 ') + (path.split('/').at(-1) || 'Word 文档');
  $('commit-info').textContent = room
    ? '将目前已同步的共同编辑成果保存到分支 ' + branch
    : '目标分支 ' + branch;
  $('commit-error').textContent = '';
  dialog.showModal();
  $(isNew ? 'target' : 'message').select();
}
async function saveShortcut() {
  if (!room) return dialogOpen();
  if (!writable) return;
  try {
    await room.flush();
    cloudStatus(room.state);
  } catch (error) {
    notice(error.message, true);
  }
}
function caption() {
  document.title = path.split('/').at(-1) + ' · gitpolar';
  $('file-title').textContent = path.split('/').at(-1);
  $('revision').textContent =
    repo +
    ' / ' +
    (branch || '历史版本') +
    (base.match(/^[0-9a-f]{40}$/) && !/^0+$/.test(base) ? ' @ ' + base.slice(0, 8) : '');
  $('back').href = repoLink();
}
async function download() {
  try {
    const buffer = await editor?.bytes();
    if (!buffer) throw Error('文档尚未准备好。');
    const a = document.createElement('a'),
      url = URL.createObjectURL(
        new Blob([buffer], {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        }),
      );
    a.href = url;
    a.download = path.split('/').at(-1);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (e) {
    notice(e.message, true);
  }
}
$('save').onclick = dialogOpen;
$('local').onclick = download;
$('cancel').onclick = () => dialog.close();
window.addEventListener('beforeunload', (e) => {
  if (dirty) {
    e.preventDefault();
    e.returnValue = '';
  }
});
window.addEventListener(
  'keydown',
  (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      e.stopPropagation();
      saveShortcut();
    }
  },
  true,
);
$('commit-form').onsubmit = async (e) => {
  e.preventDefault();
  if ($('confirm').disabled) return;
  const target = $('target').value.trim(),
    message = $('message').value.trim();
  if (!/\.docx$/i.test(target) || !message) {
    $('commit-error').textContent = '请填写以 .docx 结尾的路径和提交说明。';
    return;
  }
  $('confirm').disabled = true;
  $('cancel').disabled = true;
  $('commit-error').textContent = '';
  try {
    if (room) {
      const result = await room.commit(message);
      base = result.oid;
      lastCommit = result.unchanged ? '此版本已提交' : '已提交 ' + base.slice(0, 8);
      caption();
      dialog.close();
      cloudStatus(room.state);
      return;
    }
    const savedGeneration = generation,
      buffer = await editor.bytes();
    if (!buffer) throw Error('无法导出当前文档。');
    const args = new URLSearchParams({ path: target, branch, base, message, ...(isNew ? { new: '1' } : {}) });
    const reply = await get(rootUrl + '/office/document?' + args, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      body: buffer,
    });
    const data = await reply.json();
    if (path !== target) editor.rename(target.split('/').at(-1));
    path = target;
    isNew = false;
    base = data.oid;
    dirty = generation !== savedGeneration;
    history.replaceState(null, '', '/office/?' + new URLSearchParams({ repo, branch, ref: base, path }));
    caption();
    dialog.close();
    notice(dirty ? '有后续修改待提交' : data.unchanged ? '文档内容一致' : '已提交 ' + base.slice(0, 8));
    if (!dirty && /\.doc$/i.test(original)) location.replace(liveUrl());
  } catch (err) {
    $('commit-error').textContent = err.message;
    if (!room) notice('草稿仍在编辑器中', true);
  } finally {
    $('confirm').disabled = false;
    $('cancel').disabled = false;
  }
};
function liveUrl() {
  return '/office/?' + new URLSearchParams({ repo, branch, path });
}
function cloudStatus(s) {
  dirty = s.pending;
  if (!s.writable && writable) {
    writable = false;
    editor?.readOnly();
  }
  if (base !== s.base) {
    base = s.base;
    caption();
  }
  $('save').disabled = !s.writable || !s.connected || Boolean(s.error) || s.diverged;
  if (s.pending || s.version > s.committed) lastCommit = '';
  const text =
    s.error ||
    (s.diverged
      ? 'Git 中有更新 · 草稿已保留'
      : !s.connected
        ? s.pending
          ? '离线 · 等待同步'
          : '正在重新连接'
        : s.pending
          ? '正在保存…'
          : !s.writable
            ? '只读 · 已同步'
            : lastCommit || (s.version > s.committed ? '草稿已自动保存' : '已与 Git 同步'));
  if (state.textContent !== text) notice(text, Boolean(s.error || s.diverged));
  state.dataset.cloud = s.connected && !s.error && !s.pending ? 'saved' : 'waiting';
  const key = JSON.stringify(s.members);
  if (key === lastMembers) return;
  lastMembers = key;
  const avatars = s.members.slice(0, 3).map((member) => {
    const avatar = document.createElement('span');
    avatar.className = 'gp-avatar';
    avatar.title = member.name;
    avatar.style.backgroundColor = member.color;
    avatar.textContent = Array.from(member.name.trim())[0] || '人';
    return avatar;
  });
  const label = document.createElement('span');
  label.textContent = s.members.length + ' 人在线';
  $('people').replaceChildren(...avatars, label);
  $('member-list').replaceChildren(
    ...s.members.map((m) => {
      const li = document.createElement('li');
      li.textContent = m.name;
      return li;
    }),
  );
}
function showShare() {
  $('share-link').value = new URL(liveUrl(), location.origin).href;
  $('copy-result').textContent = '';
  $('share-dialog').showModal();
}
$('share').onclick = $('people').onclick = showShare;
$('close-share').onclick = () => $('share-dialog').close();
$('copy').onclick = async () => {
  const input = $('share-link');
  input.focus();
  input.select();
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(input.value);
    else if (!document.execCommand('copy')) throw Error();
    $('copy-result').textContent = '链接已复制';
  } catch {
    $('copy-result').textContent = '链接已选中，可按 Ctrl+C 复制。';
  }
};
async function createDocument() {
  const form = $('create-form'),
    name = $('new-name');
  const folder = original.replace(/\/$/, '');
  $('create-info').textContent = [repo, branch, folder].filter(Boolean).join(' / ');
  $('exit-create').onclick = () => location.assign(repoLink());
  const createDialog = $('create-dialog');
  createDialog.addEventListener('cancel', () => location.assign(repoLink()));
  form.onsubmit = async (e) => {
    e.preventDefault();
    let title = name.value.trim();
    if (!title || /[\/\\]/.test(title)) {
      $('create-error').textContent = '请输入文件名。';
      return;
    }
    if (!/\.docx$/i.test(title)) title += '.docx';
    const target = (folder ? folder + '/' : '') + title;
    $('create').disabled = true;
    $('create-error').textContent = '';
    try {
      await get(rootUrl + '/office/create?' + new URLSearchParams({ branch, base, path: target }), {
        method: 'POST',
      });
      path = target;
      location.replace(liveUrl());
    } catch (e) {
      $('create-error').textContent = e.message;
      $('create').disabled = false;
    }
  };
  notice('新建 Word 文档');
  createDialog.showModal();
  name.focus();
  name.setSelectionRange(0, name.value.lastIndexOf('.'));
}
async function open() {
  if (!repo || (!original && !isNew)) throw Error('请从仓库文件页打开文档。');
  const session = await (await get('/api/session')).json();
  if (!session.user) {
    location.replace('/login/?' + new URLSearchParams({ returnTo: location.pathname + location.search }));
    return;
  }
  const repoData = await (await get(rootUrl)).json();
  const liveWord = Boolean(branch) && !isNew && /\.docx$/i.test(original) && repoData.kind !== 'album';
  if (!repoData.empty && (liveWord || isNew)) base = branch || base;
  if (!isNew || !repoData.empty) {
    const pinned = await (await get(rootUrl + '/context?' + new URLSearchParams({ ref: base }))).json();
    if (!pinned.revision?.oid) throw Error('找不到此文档版本。');
    base = pinned.revision.oid;
  } else base = '0'.repeat(40);
  if (!isNew && /\.(pptx?|ppsx?|odp)$/i.test(original)) {
    caption();
    await import('/office/slides.js');
    const slides = document.createElement('gitpolar-slides');
    Object.assign(slides.dataset, { repo, ref: base, path: original });
    workspace.replaceChildren(slides);
    return;
  }
  const legacy = !isNew && /\.doc$/i.test(original);
  if (!isNew && !legacy && !/\.docx$/i.test(original)) throw Error('请选择 Word 或 PowerPoint 文件。');
  writable = Boolean(branch) && session.user.role !== 'reader' && repoData.kind !== 'album';
  if (isNew && !writable) throw Error('请在可写分支上新建 Word 文档。');
  let source = 'blank';
  caption();
  notice('正在打开 Word…');
  const params = new URLSearchParams({ ref: base, path: original });
  if (legacy) {
    while (true) {
      const meta = await get(rootUrl + '/office/preview?' + params);
      if (meta.status !== 202) break;
      await new Promise((r) => setTimeout(r, 1400));
    }
  }
  if (!isNew && !liveWord) {
    const reply = await get(rootUrl + '/office/document?' + params);
    source = new Uint8Array(await reply.arrayBuffer());
  }
  if (legacy && writable) {
    isNew = true;
    path = original + 'x';
  }
  if (isNew && !legacy) {
    await createDocument();
    return;
  }
  const stylesheet = document.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '/office/word.css';
  document.head.append(stylesheet);
  const { mount, joinRoom } = await import('/office/word.js');
  if (liveWord) {
    room = await joinRoom({ repoUrl: rootUrl, branch, path, user: session.user, get, changed: cloudStatus });
    source = room.document;
    writable = room.state.writable;
    base = room.state.base;
    history.replaceState(null, '', liveUrl());
  }
  caption();
  editor = mount(workspace, {
    document: source,
    edit: writable,
    modules: room?.modules,
    name: path.split('/').at(-1),
    author: session.user.name || session.user.username,
    ready() {
      ready = true;
      $('save').hidden = !writable;
      $('local').hidden = false;
      if (room) {
        try {
          room.start();
          $('share').hidden = false;
          $('people').hidden = false;
        } catch (e) {
          notice(e.message, true);
          $('save').disabled = true;
        }
        return;
      }
      notice(writable ? (legacy ? '将另存为 DOCX' : isNew ? '新文档' : '可编辑') : '只读版本');
    },
    change() {
      if (room) {
        if (ready) room.input();
        return;
      }
      if (ready && writable) {
        generation++;
        dirty = true;
        notice('有修改待提交');
      }
    },
    commit: saveShortcut,
  });
}
open().catch((e) => {
  notice('打开失败', true);
  const p = document.createElement('p');
  p.className = 'gp-message';
  p.textContent = e.message;
  workspace.replaceChildren(p);
});
