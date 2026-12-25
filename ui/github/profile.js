/**
 * GitHub preset user profile view, contribution heatmap, pinned repositories, and avatar editing.
 */

import {
  canTeam,
  empty,
  getHashQuery,
  panel,
  profileHref,
  translateLabel,
} from './cache.js';

function catalogCard(c, r, editable, label) {
  return `<article class="gh-pinned"><div>${c.icon('repo')}<a href="${c.repoHref(r.name)}">${c.escape(r.name)}</a><span class="label">${c.escape(label(r.visibility) || '内部可见')}</span>${editable ? `<button class="gh-pin-option" data-gh-action="pins" title="自定义置顶仓库" aria-label="自定义置顶仓库">${c.icon('kebab-horizontal')}</button>` : ''}</div><p>${c.escape(r.description || '')}</p><footer><span><i class="language-dot ${r.kind === 'album' ? 'lang-photos' : 'lang-markdown'}"></i>${r.kind === 'album' ? '照片' : r.kind === 'solidworks' ? 'SolidWorks' : '文件'}</span><span>${c.icon('star')}${r.starCount || 0}</span>${Number.isFinite(r.forkCount) ? `<span>${c.icon('repo-forked')}${r.forkCount}</span>` : ''}</footer></article>`;
}

function renderContributionGraph(p) {
  const year = Number(p.year);
  const today = new Date();
  const last = new Date((p.last || year + '-12-31') + 'T00:00:00Z');
  const first = new Date((p.first || year + '-01-01') + 'T00:00:00Z');
  const start = new Date(first);
  start.setUTCDate(start.getUTCDate() - start.getUTCDay());
  const end = new Date(last);
  end.setUTCDate(end.getUTCDate() + 6 - end.getUTCDay());
  const cells = [];
  for (let date = new Date(start); date <= end; date.setUTCDate(date.getUTCDate() + 1)) {
    const day = date.toISOString().slice(0, 10);
    const n = p.days[day] || 0;
    const level = n === 0 ? 0 : n < 3 ? 1 : n < 6 ? 2 : n < 10 ? 3 : 4;
    cells.push(
      `<span role="img" aria-label="${day} 有 ${n} 次贡献" title="${day} 有 ${n} 次贡献" class="gh-day level-${level}${date < first || date > last ? ' outside' : ''}"></span>`,
    );
  }
  const years = Array.from(
    new Set([year, ...(p.years || []), ...Array.from({ length: 5 }, (_, i) => today.getFullYear() - i)]),
  ).sort((a, b) => b - a);
  const monthCount =
    (last.getUTCFullYear() - first.getUTCFullYear()) * 12 +
    last.getUTCMonth() -
    first.getUTCMonth() +
    1;
  const months = Array.from({ length: monthCount }, (_, i) =>
    new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + i, 1)).toLocaleString('zh-CN', {
      month: 'short',
      timeZone: 'UTC',
    }),
  );

  return `<section class="gh-contributions"><div class="section-head"><h2>${p.trailing ? '过去一年' : p.year + ' 年'}共 ${p.total} 次贡献</h2><label class="gh-year-picker">年份<select id="gh-contribution-year" aria-label="贡献年份"><option value="" ${p.trailing ? 'selected' : ''}>过去一年</option>${years.map((y) => `<option value="${y}"${!p.trailing && y === year ? ' selected' : ''}>${y}</option>`).join('')}</select></label></div><div class="gh-contribution-box"><div class="gh-calendar-scroll"><div class="gh-calendar-months">${months.map((m) => `<span>${m}</span>`).join('')}</div><div class="gh-calendar"><div class="gh-weekdays"><span>周一</span><span>周三</span><span>周五</span></div><div class="gh-heatmap">${cells.join('')}</div></div></div><div class="gh-calendar-key"><span></span><span>少 ${[0, 1, 2, 3, 4].map((l) => `<i class="gh-day level-${l}"></i>`).join('')} 多</span></div></div></section>`;
}

function demoProfile(c, username) {
  return {
    username,
    name: username,
    bio: '',
    company: '',
    location: '',
    website: '',
    createdAt: '2026-01-01',
    pins: c.pinned,
    repositories: c.repos.map((r) => r.name),
    starred: c.repos.filter((r) => r.starred).map((r) => r.name),
    year: String(new Date().getFullYear()),
    days: {},
    total: 0,
    activity: [],
    own: true,
    followers: 0,
    following: 0,
  };
}

function profileFormBody(c, p) {
  const fields = [
    ['name', p.feishuName ? '昵称' : '名称', 100, p.nickname ?? p.name],
    ['bio', '个人简介', 160, p.bio],
    ['company', '单位', 100, p.company],
    ['location', '所在地', 100, p.location],
    ['website', '网址', 240, p.website],
  ];
  return `<h1 class="gh-settings-title">公开资料</h1><div class="gh-profile-edit-layout"><form id="gh-profile-form" class="gh-profile-form">${fields
    .map(
      ([name, labelText, max, value]) =>
        `<label class="field">${labelText}${name === 'bio' ? `<textarea name="${name}" rows="3" maxlength="${max}">${c.escape(value)}</textarea>` : `<input name="${name}" value="${c.escape(value)}" maxlength="${max}">`}</label>`,
    )
    .join('')}<p class="gh-form-note">${p.feishuName ? `飞书姓名：${c.escape(p.feishuName)} · ` : ''}Git 用户名：${c.escape(p.username)}。</p><button class="button primary" type="submit">更新个人资料</button><p id="gh-setting-feedback" role="status"></p></form><div class="gh-settings-avatar"><h2>头像</h2>${c.avatar(p.username)}${c.onServer ? '<label class="field">上传头像<input id="gh-avatar-upload" type="file" accept="image/png,image/jpeg,image/webp"></label><button class="button" id="gh-avatar-reset">重置头像</button>' : ''}</div></div>`;
}

export function renderProfilePage(c, cache, username, tab = 'overview', env = {}) {
  const win = env.window !== undefined ? env.window : globalThis.window;
  const loc = env.location !== undefined ? env.location : globalThis.location;
  const label = (v) => translateLabel(v, win);

  cache.current = c;
  if (tab === 'auto-approval') {
    loc?.replace?.('#/settings/auto-approval');
    return '';
  }
  const targetUsername = username || c.session?.user?.username || 'polar-lab';
  const selectedYear = getHashQuery(loc).get('year');
  const profileKey = targetUsername + (selectedYear ? ':' + selectedYear : '');
  const result = c.onServer
    ? cache.load(
        c,
        'profile',
        profileKey,
        'profiles/' + encodeURIComponent(targetUsername) + (selectedYear ? '?year=' + encodeURIComponent(selectedYear) : ''),
      )
    : { data: demoProfile(c, targetUsername) };

  if (result.loading) return '<div class="gh-loading" role="status">正在加载个人资料…</div>';
  if (result.error) return panel(empty(c, '无法加载个人资料', result.error));
  const p = result.data;

  if (tab === 'edit' && p.own) {
    return `<div class="gh-settings-wrap"><header class="gh-settings-head">${c.avatar(p.username, 'large')}<div><strong>${c.escape(p.name || p.username)}</strong><span>编辑个人公开资料与头像</span></div><a class="button" href="#/profile">查看我的个人资料</a></header>${profileFormBody(c, p)}</div>`;
  }

  const tabs = [
    ['overview', 'book', '概览', null],
    ['repositories', 'repo', '仓库', p.repositories.length],
    ['projects', 'project', '项目', null],
    ['packages', 'repo', '软件包', p.packages?.length || null],
    ['stars', 'star', '收藏', p.starred.length],
  ];
  const profileRepos = c.repos.filter((r) => p.repositories.includes(r.name));
  const stars = c.repos.filter((r) => p.starred.includes(r.name));
  let content = '';

  if (tab === 'repositories' || tab === 'stars') {
    const items = tab === 'repositories' ? profileRepos : stars;
    content = `<div class="gh-profile-repo-filters"><input class="form-input" id="gh-profile-repo-search" type="search" placeholder="查找仓库…" aria-label="在个人资料中查找仓库">${p.own && c.canContribute() && tab === 'repositories' ? `<button class="button primary" data-action="new-repo">${c.icon('repo')}新建</button>` : ''}</div><div id="gh-profile-repos">${items.length ? items.map((r) => `<article class="gh-profile-repo"><div><h2><a href="${c.repoHref(r.name)}">${c.escape(r.name)}</a><span class="label">内部可见</span></h2><p>${c.escape(r.description || '')}</p><small>${c.escape(label(r.language) || '文件')} · ${c.icon('star')} ${r.starCount || 0} · 更新于${c.escape(r.updated)}</small></div>${c.starButton(r)}</article>`).join('') : empty(c, tab === 'stars' ? '暂无收藏的仓库' : '暂无仓库', '')}</div>`;
  } else if (tab === 'projects' || tab === 'packages') {
    const records = tab === 'projects' ? p.projects || [] : p.packages || [];
    content =
      records
        .map((item) =>
          panel(`<a href="${c.repoHref(item.repo, tab)}">${c.escape(item.title || item.name)}</a><p>${c.escape(item.repo)} ${c.escape(item.version || '')}</p>`),
        )
        .join('') || empty(c, tab === 'projects' ? '暂无项目' : '暂无软件包', '');
  } else if (['followers', 'following'].includes(tab)) {
    const members = cache.load(
      c,
      'request',
      targetUsername + '/' + tab,
      'profiles/' + encodeURIComponent(targetUsername) + '/' + tab,
    );
    content = `<h2 class="gh-content-title">${tab === 'followers' ? '关注者' : '我的关注'}</h2>${members.loading ? '<p>正在加载…</p>' : members.error ? empty(c, '无法加载成员', members.error) : members.data.users.length ? members.data.users.map((u) => `<a class="gh-person-row" href="${profileHref(c, '', u.username)}">${c.avatar(u.username, 'large')}<span><strong>${c.escape(u.name)}</strong><span class="muted">${c.escape(u.username)}</span><p>${c.escape(u.bio || '')}</p></span></a>`).join('') : empty(c, tab === 'followers' ? '暂无关注者' : '尚未关注任何人', '', 'person')}`;
  } else {
    const pinned = p.pins.length ? c.repos.filter((r) => p.pins.includes(r.name)) : profileRepos.slice(0, 6);
    content = `<div class="section-head gh-pinned-title"><h2>${p.pins.length ? '已置顶' : '热门仓库'}</h2>${p.own && canTeam(c) ? '<button class="gh-link" data-gh-action="pins">管理置顶仓库</button>' : ''}</div><div class="gh-pinned-grid">${pinned.map((r) => catalogCard(c, r, p.own && canTeam(c), label)).join('') || panel(empty(c, '暂无仓库', ''))}</div>${renderContributionGraph(p)}<section class="gh-contribution-activity"><h2>贡献动态</h2>${
      p.activity.length
        ? p.activity
            .slice(0, 10)
            .map(
              (event) =>
                `<article>${c.icon(event.type === 'commit' ? 'git-commit' : 'issue-opened')}<div><p><a href="${event.type === 'album' ? '/albums/?repo=' + encodeURIComponent(event.repo) + '&pull=' + event.number + '#/pulls' : c.repoHref(event.repo, event.type === 'commit' ? 'graph' : event.type === 'pull' ? 'pulls' : 'issues') + (event.type === 'commit' ? '' : '/' + event.number)}">${c.escape(event.message)}</a></p><small>${c.escape(event.repo)} · ${event.date}</small></div></article>`,
            )
            .join('')
        : panel(empty(c, '暂无贡献记录', '', 'history'))
    }</section>`;
  }

  return `<nav class="gh-profile-tabs" aria-label="个人资料导航"><div class="gh-profile-tabs-inner"><span class="gh-tab-spacer"></span>${tabs.map(([key, symbol, title, count]) => `<a href="${profileHref(c, key === 'overview' ? '' : key, targetUsername) + (selectedYear ? '?year=' + encodeURIComponent(selectedYear) : '')}" ${key === tab ? 'aria-current="page"' : ''}>${c.icon(symbol)}${title}${count != null ? `<span class="count">${count}</span>` : ''}</a>`).join('')}</div></nav><div class="gh-profile-layout"><aside class="gh-profile-sidebar"><div class="gh-profile-avatar">${c.avatar(p.username)}</div><h1><strong>${c.escape(p.name)}</strong><span>${c.escape(p.username)}</span></h1>${p.nickname && p.nickname !== p.name ? `<p class="gh-bio">昵称：${c.escape(p.nickname)}</p>` : ''}${p.bio ? `<p class="gh-bio">${c.escape(p.bio)}</p>` : ''}${p.own ? `<div class="gh-profile-actions"><a href="#/profile/edit" class="button gh-full-width">编辑个人资料</a><a href="/app/" class="button gh-full-width gh-aa-profile-btn">${c.icon('download')}<span>下载 Android App</span></a></div>` : `<button class="button gh-full-width" data-gh-action="follow" data-username="${c.escape(targetUsername)}" aria-pressed="${Boolean(p.isFollowing)}">${p.isFollowing ? '取消关注' : '关注'}</button>`}<div class="gh-follow-counts">${c.icon('person')}<a href="${profileHref(c, 'followers', targetUsername)}"><strong>${p.followers}</strong> 位关注者</a> · <a href="${profileHref(c, 'following', targetUsername)}">关注了 <strong>${p.following}</strong> 人</a></div><ul class="gh-profile-meta">${p.company ? `<li>${c.icon('repo')}${c.escape(p.company)}</li>` : ''}${p.location ? `<li>${c.icon('globe')}${c.escape(p.location)}</li>` : ''}${p.website ? `<li>${c.icon('link')}<a href="${c.escape(p.website)}" rel="noreferrer" target="_blank">${c.escape(p.website.replace(/^https?:\/\//, ''))}</a></li>` : ''}<li>${c.icon('history')}加入于 ${new Date(p.createdAt).toLocaleDateString('zh-CN')}</li></ul><section class="gh-profile-organizations"><h2>组织</h2><a href="#/repos">${c.avatar(c.session?.namespace || 'polar-lab', 'large org')}<span>${c.escape(c.session?.namespace || 'polar-lab')}</span></a></section></aside><main class="gh-profile-main">${content}</main></div>`;
}

export function openPinsDialog(c, cache, env = {}) {
  const loc = env.location !== undefined ? env.location : globalThis.location;
  const username = c.session?.user?.username || 'polar-lab';
  const year = getHashQuery(loc).get('year');
  const p = cache.get('profile', username + (year ? ':' + year : ''))?.data;
  const chosen = p?.pins || [];
  c.openDialog(
    '管理置顶仓库',
    `<form id="gh-pins-form"><div class="gh-pin-choices">${c.repos.map((r) => `<label><input name="repo" type="checkbox" value="${c.escape(r.name)}" ${chosen.includes(r.name) ? 'checked' : ''}>${c.icon('repo')}${c.escape(r.name)}</label>`).join('')}</div><p id="gh-pin-feedback" role="status"></p><div class="dialog-actions"><button class="button primary" type="submit">保存置顶设置</button></div></form>`,
  );
}

export async function handleProfileSubmit(form, c, cache) {
  const button = form.querySelector('[type=submit]');
  if (button) button.disabled = true;
  const data = new FormData(form);
  const input = form.id === 'gh-pins-form' ? { pins: data.getAll('repo') } : Object.fromEntries(data);
  const feedback = form.querySelector('[role=status]');
  try {
    await c.api('me/profile', { method: 'PATCH', body: input });
    cache.clear('profile');
    if (form.id === 'gh-pins-form') form.closest('dialog')?.close();
    c.rerender();
    c.notify('个人资料已更新。');
  } catch (err) {
    if (feedback) feedback.textContent = err.message;
  } finally {
    if (button) button.disabled = false;
  }
}

export async function handleAvatarUpload(inputEl, c, env = {}) {
  if (!inputEl?.files?.length) return;
  const doc = env.document !== undefined ? env.document : globalThis.document;
  try {
    const pic = await createImageBitmap(inputEl.files[0]);
    const size = Math.min(pic.width, pic.height);
    const canvas = doc.createElement('canvas');
    canvas.width = canvas.height = 160;
    canvas.getContext('2d').drawImage(pic, (pic.width - size) / 2, (pic.height - size) / 2, size, size, 0, 0, 160, 160);
    pic.close();
    await c.api('me/avatar', { method: 'PUT', body: { png: canvas.toDataURL('image/png').split(',')[1] } });
    await c.refresh({ force: true });
  } catch (error) {
    c.notify(error.message);
  }
}

export async function handleAvatarReset(c) {
  try {
    await c.api('me/avatar', { method: 'DELETE' });
    await c.refresh({ force: true });
  } catch (err) {
    c.notify(err.message);
  }
}
