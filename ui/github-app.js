/* GitHub preset views (works alongside workspace tabs including standrobot串口). Existing repository/CAD tools remain the source of actions. */
(() => {
  let current,
    profileCache = new Map(),
    requestCache = new Map(),
    autoApprovalCache = new Map(),
    tokenCache = new Map(),
    mcpTokenCache = new Map(),
    notifSettingsCache = new Map(),
    lastCreatedToken = null,
    lastCreatedMcpToken = null,
    mcpConfigTab = 'json',
    feed = 'all';
  const label = window.GitpolarLabel;
  const A = () => window.GitpolarAppearance;
  const isGithub = () => A()?.current.preset === 'github';
  const panel = (body, extra = '') => `<section class="gh-box ${extra}">${body}</section>`;
  function execDirectClipboardCopy(value) {
    const prev = document.activeElement;
    const host = document.querySelector('dialog[open]') || document.body || document.documentElement;
    const ta = document.createElement('textarea');
    ta.className = 'gp-clipboard-sink';
    ta.value = String(value ?? '');
    ta.setAttribute('readonly', '');
    ta.setAttribute('aria-hidden', 'true');
    ta.tabIndex = -1;
    host.appendChild(ta);
    let copied = false;
    try {
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      copied = Boolean(document.execCommand && document.execCommand('copy'));
    } catch {
      copied = false;
    } finally {
      ta.remove();
      if (prev && typeof prev.focus === 'function') {
        try { prev.focus({ preventScroll: true }); } catch {}
      }
    }
    return copied;
  }
  async function copyDirectWithFeedback(text, buttonEl, c, toastMessage) {
    const str = String(text ?? '');
    let copied = false;
    if (window.isSecureContext && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(str);
        copied = true;
      } catch {
        copied = execDirectClipboardCopy(str);
      }
    } else {
      copied = execDirectClipboardCopy(str);
    }
    if (copied && buttonEl) {
      if (!buttonEl.dataset.origHtml) buttonEl.dataset.origHtml = buttonEl.innerHTML;
      buttonEl.innerHTML = `${c.icon('check-circle')}已复制`;
      clearTimeout(buttonEl._copyFeedbackTimer);
      buttonEl._copyFeedbackTimer = setTimeout(() => {
        if (buttonEl.isConnected && buttonEl.dataset.origHtml) {
          buttonEl.innerHTML = buttonEl.dataset.origHtml;
        }
      }, 1600);
    }
    c.notify(copied ? toastMessage : '当前环境限制了剪贴板自动写入，请选中文本后按 Ctrl+C 复制。');
    return copied;
  }
  function empty(c, title, description = '', icon = 'repo') {
    return `<div class="gh-empty">${c.icon(icon, 28)}<h2>${c.escape(title)}</h2>${description ? `<p>${c.escape(description)}</p>` : ''}</div>`;
  }
  function recent(c) {
    return [...c.repos].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }
  const canTeam = (c) => !c.session?.user?.personalOnly;
  function profileHref(c, tab = '', username = c.session?.user?.username || 'polar-lab') {
    return '#/users/' + encodeURIComponent(username) + (tab ? '/' + tab : '');
  }
  function catalogCard(c, r, editable = true) {
    return `<article class="gh-pinned"><div>${c.icon('repo')}<a href="${c.repoHref(r.name)}">${c.escape(r.name)}</a><span class="label">${c.escape(label(r.visibility) || '内部可见')}</span>${editable ? `<button class="gh-pin-option" data-gh-action="pins" title="自定义置顶仓库" aria-label="自定义置顶仓库">${c.icon('kebab-horizontal')}</button>` : ''}</div><p>${c.escape(r.description || '')}</p><footer><span><i class="language-dot ${r.kind === 'album' ? 'lang-photos' : 'lang-markdown'}"></i>${r.kind === 'album' ? '照片' : r.kind === 'solidworks' ? 'SolidWorks' : '文件'}</span><span>${c.icon('star')}${r.starCount || 0}</span>${Number.isFinite(r.forkCount) ? `<span>${c.icon('repo-forked')}${r.forkCount}</span>` : ''}</footer></article>`;
  }
  function repoActor(c,r) {
    const author = r.empty ? (r.creator?.name || r.creator?.username || r.owner) : (r.commit?.authorName || r.commit?.author || r.owner);
    const known = r.empty?r.creator?.username:r.commit?.username;
    const body = `${c.avatar(known || r.commit?.author || author,'large')}<strong>${c.escape(author)}</strong>`;
    return known ? `<a class="gh-actor" href="${profileHref(c,'',known)}">${body}</a>` : `<span class="gh-actor">${body}</span>`;
  }
  function loadCached(c, key, url, map, force = false) {
    if (force) map.delete(key);
    if (!map.has(key)) {
      const value = { loading: true };
      map.set(key, value);
      c.api(url)
        .then((data) => {
          if (map.get(key) !== value) return;
          map.set(key, { data });
          if (current && location.hash === current.hash) current.rerender();
        })
        .catch((e) => {
          if (map.get(key) !== value) return;
          map.set(key, { error: e.message });
          if (current && location.hash === current.hash) current.rerender();
        });
    }
    return map.get(key);
  }
  function albumPulls(c) {
    if (!c.onServer || !canTeam(c)) return [];
    const albums = c.repos.filter((r) => r.kind === 'album');
    return [...(c.codePulls||[]),...albums.flatMap((repo) => {
      const result = loadCached(c, repo.name, 'repos/' + repo.name + '/album/pulls', requestCache);
      return (result.data?.pulls || []).map((p) => ({ ...p, album:true, repo: repo.name }));
    })];
  }
  const pullHref = (c,p) => p.album ? `/albums/?repo=${encodeURIComponent(p.repo)}&pull=${p.number}#/pulls` : c.repoHref(p.repo,'pulls')+'/'+p.number;
  function dashboard(c) {
    current = c;
    const followingView = new URLSearchParams(location.hash.split('?')[1]).get('feed') === 'following';
    const user = c.session?.user || { username: 'polar-lab', name: 'polar-lab' },
      all = recent(c),
      mine = c.onServer ? all.filter((r) => r.creator_id === user.id) : all;
    const people = followingView && c.onServer && canTeam(c)
      ? loadCached(c, user.username + '/following', 'profiles/' + encodeURIComponent(user.username) + '/following', requestCache)
      : {data:{users:[]}};
    const followed = new Set((people.data?.users || []).map((u) => u.username));
    const requests = albumPulls(c),
      open = requests.filter((p) => p.state === 'open');
    const feedItems = [];
    if (feed === 'all' || feed === 'repos')
      for (const r of all.filter((r) => !followingView || followed.has(r.empty?r.creator?.username:r.commit?.username) || followed.has(r.creator?.username)))
        feedItems.push({
          date: r.updatedAt || '',
          html: `<article class="gh-feed-card"><header>${repoActor(c,r)}<span>${r.empty ? '创建了仓库' : '推送到了'} <a href="${c.repoHref(r.name)}">${c.escape(r.owner)}/${c.escape(r.name)}</a></span><small>${c.escape(r.updated)}</small></header>${panel(`<div class="gh-feed-title"><a href="${c.repoHref(r.name)}">${c.icon('repo')}${c.escape(r.owner)} / <strong>${c.escape(r.name)}</strong></a>${c.starButton(r)}</div><p>${c.escape(r.description || '')}</p>${r.empty ? '<p class="muted">暂无提交</p>' : `<div class="gh-commit-line">${c.icon('git-commit')}<a href="${c.repoHref(r.name, 'graph')}">${c.escape(r.commit?.message || '')}</a><code>${c.escape(r.commit?.hash || '')}</code></div>`}<footer><span>${c.icon('git-branch')}${c.escape(r.defaultBranch || 'main')}</span><span>${c.icon('star')} ${r.starCount || 0}</span>${r.kind === 'album' ? `<a href="/albums/?repo=${encodeURIComponent(r.name)}">打开相册 →</a>` : ''}</footer>`)}</article>`,
        });
    if (feed === 'all' || feed === 'issues')
      for (const t of c.tickets.filter((t) => !followingView || followed.has(t.author)).slice(0, 12))
        feedItems.push({
          date: t.createdAt || t.updatedAt || '',
          html: `<article class="gh-feed-card"><header>${c.avatar(t.author, 'large')}<strong>${c.escape(t.author)}</strong><span>创建了问题，所在仓库为 <a href="${c.repoHref(t.repo)}">${c.escape(t.repo)}</a></span></header>${panel(`<div class="gh-feed-title"><a href="${c.repoHref(t.repo, 'issues')}/${t.id}">${c.icon('issue-opened')} ${c.escape(t.title)} <span class="muted">#${t.id}</span></a></div><p>${c.escape(t.body?.slice(0, 180) || '')}</p>`)}</article>`,
        });
    if (feed === 'all' || feed === 'pulls')
      for (const p of requests.filter((p) => !followingView || followed.has(p.author)).slice(0, 15))
        feedItems.push({
          date: p.createdAt,
          html: `<article class="gh-feed-card"><header>${c.avatar(p.author, 'large')}<strong>${c.escape(p.author)}</strong><span>创建了合并请求</span><small>${p.createdAt.slice(0, 10)}</small></header>${panel(`<div class="gh-feed-title"><a href="${pullHref(c,p)}">${c.icon('git-pull-request')} ${c.escape(p.title)} #${p.number}</a><span class="label">${c.escape(label(p.state))}</span></div><p>${c.escape(p.repo)} · ${p.album?`${p.added} 张新照片 · ${p.edited} 张整理`:`${c.escape(p.head)} → ${c.escape(p.base)}`}</p>`)}</article>`,
        });
    feedItems.sort((a, b) => b.date.localeCompare(a.date));
    return `<div class="gh-dashboard"><aside class="gh-dashboard-sidebar"><a class="gh-sidebar-account" href="${profileHref(c)}">${c.avatar(user.username, 'large')}<strong>${c.escape(user.name || user.username)}</strong>${c.icon('chevron-down')}</a><div class="section-head"><h2>我的仓库</h2>${c.canContribute() ? `<button class="button primary small" data-action="new-repo">${c.icon('repo')}新建</button>` : ''}</div><label class="gh-side-search"><input id="gh-side-search" class="form-input" type="search" placeholder="查找仓库…" aria-label="查找仓库"></label><div id="gh-side-repos">${
      mine
        .map(
          (r, index) =>
            `<a href="${c.repoHref(r.name)}"${index >= 7 ? ' hidden' : ''}>${c.avatar(r.owner, 'small')}<span>${c.escape(r.owner)}/${c.escape(r.name)}</span></a>`
        )
        .join('') || '<p class="muted">尚未创建仓库。</p>'
    }</div><a class="gh-show-more" href="#/profile/repositories">查看我的全部仓库</a><section class="gh-side-section"><h2>最近动态</h2>${
      c.tickets
        .slice(0, 3)
        .map(
          (t) =>
            `<a class="gh-recent" href="${c.repoHref(t.repo, 'issues')}/${t.id}">${c.icon('issue-opened')}<span>${c.escape(t.title)}<small>${c.escape(t.repo)} #${t.id}</small></span></a>`
        )
        .join('') || '<p class="muted">暂无动态</p>'
    }</section></aside><main class="gh-home-feed"><div class="gh-feed-head"><h1>首页</h1><label class="button gh-feed-filter">${c.icon('filter')}<select id="gh-feed-filter" aria-label="筛选动态"><option value="all">筛选</option><option value="repos"${feed === 'repos' ? ' selected' : ''}>仓库</option><option value="issues"${feed === 'issues' ? ' selected' : ''}>问题</option><option value="pulls"${feed === 'pulls' ? ' selected' : ''}>合并请求</option></select></label></div><nav class="gh-home-tabs" aria-label="动态列表"><a href="#/" ${!followingView ? 'aria-current="page"' : ''}>为你推荐</a><a href="#/?feed=following" ${followingView ? 'aria-current="page"' : ''}>我的关注</a></nav><div class="gh-feed-items">${people.loading ? '<p class="gh-loading" role="status">正在加载动态…</p>' : people.error ? panel(empty(c, '无法加载动态', people.error)) : feedItems.map((f) => f.html).join('') || panel(empty(c, followingView ? '关注的人暂无新动态' : '暂无动态', ''))}</div><footer class="gh-site-foot"><img src="/assets/gitpolar-logo.png" width="24" height="24" alt="">© 2026 gitpolar <a href="#/settings/appearance">外观</a><a href="#/repos">仓库</a></footer></main><aside class="gh-dashboard-right"><section class="gh-right-box"><h2>最近更改</h2><ul class="gh-change-timeline">${
      all
        .slice(0, 5)
        .map(
          (r) =>
            `<li><time>${c.escape(r.updated)}</time><a href="${c.repoHref(r.name, 'graph')}">${c.escape(r.commit?.message || r.name)}</a><small>${c.escape(r.name)}</small></li>`
        )
        .join('') || '<li>暂无更改</li>'
    }</ul></section><section class="gh-right-box"><h2>${canTeam(c) ? '团队工作区' : '我的工作区'}</h2><div class="gh-workspace-counts"><a href="#/repos"><strong>${c.repos.length}</strong> 个仓库</a><a href="#/issues"><strong>${c.tickets.filter((t) => t.state === 'open').length}</strong> 个未关闭的问题</a><a href="#/pulls"><strong>${open.length}</strong> 合并请求</a></div></section><section class="gh-right-box"><h2>浏览仓库</h2>${all.filter(r=>!r.starred && r.creator_id!==user.id).sort((a,b)=>(b.starCount||0)-(a.starCount||0))
      .slice(0, 3)
      .map(
        (r) =>
          `<div class="gh-explore-repo"><a href="${c.repoHref(r.name)}">${c.escape(r.owner)}/${c.escape(r.name)}</a><p>${c.escape(r.description || '')}</p><small>${c.icon('star')} ${r.starCount || 0} · ${c.escape(label(r.language) || '文件')}</small></div>`
      )
      .join('') || '<p class="muted">暂无更多可浏览的仓库</p>'}</section></aside></div>`;
  }
  function graph(c, p) {
    const year=Number(p.year),today=new Date();
    const last=new Date((p.last||year+'-12-31')+'T00:00:00Z');
    const first=new Date((p.first||year+'-01-01')+'T00:00:00Z'),start=new Date(first);
    start.setUTCDate(start.getUTCDate() - start.getUTCDay());
    const end = new Date(last);
    end.setUTCDate(end.getUTCDate() + 6 - end.getUTCDay());
    const cells = [];
    for (let date = new Date(start); date <= end; date.setUTCDate(date.getUTCDate() + 1)) {
      const day = date.toISOString().slice(0, 10),
        n = p.days[day] || 0,
        level = n === 0 ? 0 : n < 3 ? 1 : n < 6 ? 2 : n < 10 ? 3 : 4;
      cells.push(
        `<span role="img" aria-label="${day} 有 ${n} 次贡献" title="${day} 有 ${n} 次贡献" class="gh-day level-${level}${date < first || date > last ? ' outside' : ''}"></span>`
      );
    }
    return `<section class="gh-contributions"><div class="section-head"><h2>${p.trailing?'过去一年':p.year+' 年'}共 ${p.total} 次贡献</h2><label class="gh-year-picker">年份<select id="gh-contribution-year" aria-label="贡献年份"><option value="" ${p.trailing?'selected':''}>过去一年</option>${Array.from(new Set([year, ...(p.years||[]), ...Array.from({length: 5}, (_, i) => today.getFullYear() - i)])).sort((a,b) => b-a).map((y) => `<option value="${y}"${!p.trailing && y === year ? ' selected' : ''}>${y}</option>`).join('')}</select></label></div><div class="gh-contribution-box"><div class="gh-calendar-scroll"><div class="gh-calendar-months">${Array.from({length:(last.getUTCFullYear()-first.getUTCFullYear())*12+last.getUTCMonth()-first.getUTCMonth()+1},(_,i)=>new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+i,1)).toLocaleString('zh-CN',{month:'short',timeZone:'UTC'})).map(m=>`<span>${m}</span>`).join('')}</div><div class="gh-calendar"><div class="gh-weekdays"><span>周一</span><span>周三</span><span>周五</span></div><div class="gh-heatmap">${cells.join('')}</div></div></div><div class="gh-calendar-key"><span></span><span>少 ${[0, 1, 2, 3, 4].map((l) => `<i class="gh-day level-${l}"></i>`).join('')} 多</span></div></div></section>`;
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
  function readAndroidBridgeInfo() {
    const bridge = window.GitpolarAndroid;
    const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
    const uaMatch = /GitpolarAndroid\/([^\s]+)/i.exec(ua);
    if (bridge && typeof bridge.getInfo === 'function') {
      try {
        const parsed = JSON.parse(String(bridge.getInfo() || '{}'));
        if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
          return parsed;
        }
      } catch {}
    }
    if (bridge || uaMatch) {
      return {
        versionName: uaMatch ? uaMatch[1] : '1.0.x',
        legacyBridge: true,
        dockEnabled: true,
        bgPushEnabled: true,
        notificationsEnabled: false,
        batteryUnrestricted: false,
        pushStatus: '请升级至最新客户端以同步系统权限与隐藏 Dock 栏',
      };
    }
    return null;
  }
  function dockToggleRow(c, info) {
    if (!info) {
      return `<div class="gh-aa-rule" data-setting="android-dock"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>显示底部悬浮 Dock 栏（关闭可隐藏）</h3><span class="gh-aa-badge is-scope">Android 客户端专属</span></div><p class="gh-aa-rule-desc">控制 Android 客户端底部的液态玻璃悬浮导航栏，关闭即可彻底隐藏 Dock 栏并释放页面底部空间。当前处于网页浏览器环境，请在手机客户端打开「设置 → 外观设置」切换。</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="true" class="gh-switch" data-gh-action="app-toggle-dock" data-web-only="true"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">仅客户端</span></button></div></div>`;
    }
    const dockEnabled = info.dockEnabled !== false;
    const needsUpgrade = Boolean(info.legacyBridge) || typeof window.GitpolarAndroid?.setDockEnabled !== 'function';
    return `<div class="gh-aa-rule ${dockEnabled ? 'is-enabled' : ''}" data-setting="android-dock"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>显示底部悬浮 Dock 栏（关闭即可隐藏）</h3><span class="gh-aa-badge is-scope">Android 客户端</span></div><p class="gh-aa-rule-desc">控制屏幕底部的悬浮液态玻璃导航栏。关闭后将彻底隐藏底部 Dock 栏并释放网页底部空间，可随时从左侧导航栏最下方「设置 → 外观设置」重新开启。${needsUpgrade ? '（当前客户端版本较旧，请先点击右侧升级至最新版后即可隐藏 Dock 栏）' : ''}</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${dockEnabled ? 'true' : 'false'}" class="gh-switch ${dockEnabled ? 'is-on' : ''}" data-gh-action="app-toggle-dock"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${dockEnabled ? '已显示' : '已隐藏'}</span></button>${needsUpgrade ? `<button type="button" class="button small" data-gh-action="app-check-update">${c.icon('sync')}升级客户端</button>` : ''}</div></div>`;
  }
  function appSettingsPanel(c) {
    const info = readAndroidBridgeInfo();
    if (!info) {
      return `<h1 class="gh-settings-title">应用与 Dock 栏</h1><p class="gh-aa-intro">底部悬浮 Dock 栏与后台实时通知设置仅在 Gitpolar Android 客户端内生效。</p><section class="gh-box gh-token-card"><p class="gh-aa-rule-desc">当前处于网页浏览器环境。你可下载并安装 Android 客户端，在客户端「设置」中自由开启或关闭底部悬浮 Dock 栏。</p><div><a class="button primary" href="/app/">${c.icon('download')}前往 Android 客户端下载页</a></div></section>`;
    }
    const version = c.escape(info.versionName || '—');
    const pushStatus = c.escape(info.pushStatus || '未启用');
    const bgEnabled = Boolean(info.bgPushEnabled);
    const notifOk = Boolean(info.notificationsEnabled);
    return `<h1 class="gh-settings-title">应用与 Dock 栏</h1><p class="gh-aa-intro">管理 Gitpolar Android 客户端（v${version}）的底部悬浮 Dock 栏、后台实时通知与线上更新。</p><section class="gh-box gh-aa-group"><div class="gh-aa-rule-list">${dockToggleRow(c, info)}<div class="gh-aa-rule ${bgEnabled ? 'is-enabled' : ''}"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>后台实时通知</h3><span class="gh-aa-badge ${info.pushConnected ? 'is-role' : 'is-pending'}">v${version}</span></div><p class="gh-aa-rule-desc">${pushStatus}${notifOk ? '' : '（请在系统设置中开启通知权限）'}</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${bgEnabled ? 'true' : 'false'}" aria-pressed="${bgEnabled ? 'true' : 'false'}" class="gh-switch ${bgEnabled ? 'is-on' : ''}" data-gh-action="app-toggle-push"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${bgEnabled ? '已开启' : '已关闭'}</span></button></div></div></div></section><section class="gh-box gh-app-settings-actions"><button type="button" class="button" data-gh-action="app-check-update">${c.icon('sync')}检查线上更新</button><button type="button" class="button" data-gh-action="app-test-notify">${c.icon('inbox')}发送测试通知</button><button type="button" class="button" data-gh-action="app-open-notify-settings">${c.icon('gear')}通知权限与角标设置</button><button type="button" class="button" data-gh-action="app-open-keepalive">${c.icon('shield-check')}自启动与后台保活</button></section>`;
  }
  function profileFormBody(c, p) {
    return `<h1 class="gh-settings-title">公开资料</h1><div class="gh-profile-edit-layout"><form id="gh-profile-form" class="gh-profile-form">${[
      ['name', p.feishuName ? '昵称' : '名称', 100, p.nickname ?? p.name],
      ['bio', '个人简介', 160, p.bio],
      ['company', '单位', 100, p.company],
      ['location', '所在地', 100, p.location],
      ['website', '网址', 240, p.website],
    ]
      .map(
        ([name, label, max, value]) =>
          `<label class="field">${label}${name === 'bio' ? `<textarea name="${name}" rows="3" maxlength="${max}">${c.escape(value)}</textarea>` : `<input name="${name}" value="${c.escape(value)}" maxlength="${max}">`}</label>`
      )
      .join(
        ''
      )}<p class="gh-form-note">${p.feishuName ? `飞书姓名：${c.escape(p.feishuName)} · ` : ''}Git 用户名：${c.escape(p.username)}。</p><button class="button primary" type="submit">更新个人资料</button><p id="gh-setting-feedback" role="status"></p></form><div class="gh-settings-avatar"><h2>头像</h2>${c.avatar(p.username)}${c.onServer ? '<label class="field">上传头像<input id="gh-avatar-upload" type="file" accept="image/png,image/jpeg,image/webp"></label><button class="button" id="gh-avatar-reset">重置头像</button>' : ''}</div></div>`;
  }
  function profilePage(c, username, tab = 'overview') {
    current = c;
    if (tab === 'auto-approval') {
      location.replace('#/settings/auto-approval');
      return '';
    }
    username = username || c.session?.user?.username || 'polar-lab';
    const selectedYear = new URLSearchParams(location.hash.split('?')[1]).get('year');
    const profileKey = username + (selectedYear ? ':' + selectedYear : '');
    const result = c.onServer
      ? loadCached(c, profileKey, 'profiles/' + encodeURIComponent(username) + (selectedYear ? '?year=' + encodeURIComponent(selectedYear) : ''), profileCache)
      : { data: demoProfile(c, username) };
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
      ['packages','repo','软件包',p.packages?.length||null],
      ['stars', 'star', '收藏', p.starred.length],
    ];
    const profileRepos = c.repos.filter((r) => p.repositories.includes(r.name)),
      stars = c.repos.filter((r) => p.starred.includes(r.name));
    let content = '';
    if (tab === 'repositories' || tab === 'stars') {
      const items = tab === 'repositories' ? profileRepos : stars;
      content = `<div class="gh-profile-repo-filters"><input class="form-input" id="gh-profile-repo-search" type="search" placeholder="查找仓库…" aria-label="在个人资料中查找仓库">${p.own && c.canContribute() && tab === 'repositories' ? `<button class="button primary" data-action="new-repo">${c.icon('repo')}新建</button>` : ''}</div><div id="gh-profile-repos">${items.length ? items.map((r) => `<article class="gh-profile-repo"><div><h2><a href="${c.repoHref(r.name)}">${c.escape(r.name)}</a><span class="label">内部可见</span></h2><p>${c.escape(r.description || '')}</p><small>${c.escape(label(r.language) || '文件')} · ${c.icon('star')} ${r.starCount || 0} · 更新于${c.escape(r.updated)}</small></div>${c.starButton(r)}</article>`).join('') : empty(c, tab === 'stars' ? '暂无收藏的仓库' : '暂无仓库', '')}</div>`;
    } else if (tab==='projects' || tab==='packages') {
      const records=tab==='projects'?p.projects||[]:p.packages||[];
      content=records.map(item=>panel(`<a href="${c.repoHref(item.repo,tab)}">${c.escape(item.title||item.name)}</a><p>${c.escape(item.repo)} ${c.escape(item.version||'')}</p>`)).join('')||empty(c,tab==='projects'?'暂无项目':'暂无软件包','');
    }
    else if (['followers', 'following'].includes(tab)) {
      const members = loadCached(
        c,
        username + '/' + tab,
        'profiles/' + encodeURIComponent(username) + '/' + tab,
        requestCache
      );
      content = `<h2 class="gh-content-title">${tab === 'followers' ? '关注者' : '我的关注'}</h2>${members.loading ? '<p>正在加载…</p>' : members.error ? empty(c, '无法加载成员', members.error) : members.data.users.length ? members.data.users.map((u) => `<a class="gh-person-row" href="${profileHref(c, '', u.username)}">${c.avatar(u.username, 'large')}<span><strong>${c.escape(u.name)}</strong><span class="muted">${c.escape(u.username)}</span><p>${c.escape(u.bio || '')}</p></span></a>`).join('') : empty(c, tab==='followers'?'暂无关注者':'尚未关注任何人', '', 'person')}`;
    } else {
      const pinned = p.pins.length ? c.repos.filter((r) => p.pins.includes(r.name)) : profileRepos.slice(0, 6);
      content = `<div class="section-head gh-pinned-title"><h2>${p.pins.length ? '已置顶' : '热门仓库'}</h2>${p.own && canTeam(c) ? '<button class="gh-link" data-gh-action="pins">管理置顶仓库</button>' : ''}</div><div class="gh-pinned-grid">${pinned.map((r) => catalogCard(c, r, p.own && canTeam(c))).join('') || panel(empty(c, '暂无仓库', ''))}</div>${graph(c, p)}<section class="gh-contribution-activity"><h2>贡献动态</h2>${
        p.activity.length
          ? p.activity
              .slice(0, 10)
              .map(
                (event) =>
                  `<article>${c.icon(event.type === 'commit' ? 'git-commit' : 'issue-opened')}<div><p><a href="${event.type==='album'?'/albums/?repo='+encodeURIComponent(event.repo)+'&pull='+event.number+'#/pulls':c.repoHref(event.repo,event.type==='commit'?'graph':event.type==='pull'?'pulls':'issues')+(event.type==='commit'?'':'/'+event.number)}">${c.escape(event.message)}</a></p><small>${c.escape(event.repo)} · ${event.date}</small></div></article>`
              )
              .join('')
          : panel(
              empty(
                c,
                '暂无贡献记录',
                '',
                'history'
              )
            )
      }</section>`;
    }
    return `<nav class="gh-profile-tabs" aria-label="个人资料导航"><div class="gh-profile-tabs-inner"><span class="gh-tab-spacer"></span>${tabs.map(([key, symbol, label, count]) => `<a href="${profileHref(c, key === 'overview' ? '' : key, username) + (selectedYear ? '?year=' + encodeURIComponent(selectedYear) : '')}" ${key === tab ? 'aria-current="page"' : ''}>${c.icon(symbol)}${label}${count != null ? `<span class="count">${count}</span>` : ''}</a>`).join('')}</div></nav><div class="gh-profile-layout"><aside class="gh-profile-sidebar"><div class="gh-profile-avatar">${c.avatar(p.username)}</div><h1><strong>${c.escape(p.name)}</strong><span>${c.escape(p.username)}</span></h1>${p.nickname && p.nickname !== p.name ? `<p class="gh-bio">昵称：${c.escape(p.nickname)}</p>` : ''}${p.bio ? `<p class="gh-bio">${c.escape(p.bio)}</p>` : ''}${p.own ? `<div class="gh-profile-actions"><a href="#/profile/edit" class="button gh-full-width">编辑个人资料</a><a href="/app/" class="button gh-full-width gh-aa-profile-btn">${c.icon('download')}<span>下载 Android App</span></a></div>` : `<button class="button gh-full-width" data-gh-action="follow" data-username="${c.escape(username)}" aria-pressed="${Boolean(p.isFollowing)}">${p.isFollowing ? '取消关注' : '关注'}</button>`}<div class="gh-follow-counts">${c.icon('person')}<a href="${profileHref(c, 'followers', username)}"><strong>${p.followers}</strong> 位关注者</a> · <a href="${profileHref(c, 'following', username)}">关注了 <strong>${p.following}</strong> 人</a></div><ul class="gh-profile-meta">${p.company ? `<li>${c.icon('repo')}${c.escape(p.company)}</li>` : ''}${p.location ? `<li>${c.icon('globe')}${c.escape(p.location)}</li>` : ''}${p.website ? `<li>${c.icon('link')}<a href="${c.escape(p.website)}" rel="noreferrer" target="_blank">${c.escape(p.website.replace(/^https?:\/\//, ''))}</a></li>` : ''}<li>${c.icon('history')}加入于 ${new Date(p.createdAt).toLocaleDateString('zh-CN')}</li></ul><section class="gh-profile-organizations"><h2>组织</h2><a href="#/repos">${c.avatar(c.session?.namespace || 'polar-lab', 'large org')}<span>${c.escape(c.session?.namespace || 'polar-lab')}</span></a></section></aside><main class="gh-profile-main">${content}</main></div>`;
  }
  function appearanceSettings(c) {
    const mode = A().current;
    const appInfo = readAndroidBridgeInfo();
    return `<h1 class="gh-settings-title">外观设置</h1><h2 class="gh-setting-section">界面预设</h2><div class="gh-preset-options">${[
      ['workspace', '原版工作区'],
      ['github', 'GitHub'],
    ]
      .map(
        ([id, label]) =>
          `<button class="gh-preset-choice" data-gh-action="appearance" data-preset="${id}" aria-pressed="${mode.preset === id}"><span class="gh-preset-preview preview-${id}"><i></i><span><b></b><b></b><b></b></span><em></em></span><span class="gh-preset-caption"><strong>${c.icon(mode.preset === id ? 'check' : 'gear')} ${label}</strong></span></button>`
      )
      .join(
        ''
      )}</div><h2 class="gh-setting-section">主题模式</h2><div class="gh-theme-options">${[
      ['light', '默认浅色'],
      ['dark', '默认深色'],
      ['system', '跟随系统'],
    ]
      .map(
        ([id, label]) =>
          `<button class="gh-color-choice color-${id}" data-gh-action="color" data-mode="${id}" aria-pressed="${mode.colorMode === id}"><span><i></i><b></b><b></b></span><strong>${label}</strong></button>`
      )
      .join('')}</div><h2 class="gh-setting-section">底部悬浮 Dock 栏</h2><section class="gh-box gh-aa-group"><div class="gh-aa-rule-list">${dockToggleRow(c, appInfo)}</div></section><p id="gh-setting-feedback" class="gh-setting-feedback" role="status"></p>`;
  }
  function autoApprovalPanel(c, { embeddedInProfile = false } = {}) {
    if (!c.onServer) {
      return panel(empty(c, '演示模式不支持自动审批', '请连接服务器并登录后在个人资料中管理自动审批。', 'shield-check'));
    }
    const cacheKey = String(c.session?.user?.id || 'me');
    const result = loadCached(c, cacheKey, 'me/auto-approvals', autoApprovalCache);
    if (result.loading) return '<div class="gh-loading" role="status">正在加载自动审批设置…</div>';
    if (result.error) return panel(empty(c, '无法加载自动审批设置', result.error, 'shield-check'));
    const data = result.data || { hasPermissions: false, summary: {}, groups: [], rules: [] };
    const summary = data.summary || { totalCount: 0, enabledCount: 0, pendingCount: 0, enabledPendingCount: 0 };
    const heading = embeddedInProfile
      ? `<div class="gh-aa-head"><div><h1>${c.icon('shield-check', 20)}自动审批管理</h1><p>统一管理你名下所有审批环节的自动审批规则。开启后，新提交到你名下的申请将自动审批通过，并在审批记录中标明「自动审批」；职务变更时系统会实时校验权限。</p></div></div>`
      : `<h1 class="gh-settings-title">自动审批</h1><p class="gh-aa-intro">统一管理你名下所有审批环节的自动审批规则。开启后，新提交到你名下的申请将自动审批通过，并在审批记录中标明「自动审批」；职务变更时系统会实时校验权限。</p>`;

    if (!data.hasPermissions || !data.groups.length) {
      return `<section class="gh-aa-wrap">${heading}${panel(empty(c, '当前账号暂无审批权限', '自动审批仅对拥有审批权限的成员（如车组组长、采购负责人、CNC 负责人、相册/仓库负责人或管理员）开放。', 'shield-check'))}</section>`;
    }

    const allEnabled = summary.totalCount > 0 && summary.enabledCount === summary.totalCount;
    const noneEnabled = summary.enabledCount === 0;
    const toolbar = `<div class="gh-aa-summary-bar"><div class="gh-aa-stats"><div class="gh-aa-stat"><span>已开启规则</span><strong>${summary.enabledCount} / ${summary.totalCount}</strong></div><div class="gh-aa-stat"><span>当前全部待审批</span><strong class="${summary.pendingCount > 0 ? 'is-amber' : ''}">${summary.pendingCount}</strong></div><div class="gh-aa-stat"><span>已开启项待审批</span><strong class="${summary.enabledPendingCount > 0 ? 'is-green' : ''}">${summary.enabledPendingCount}</strong></div></div><div class="gh-aa-actions"><button type="button" class="button small" data-gh-action="aa-toggle-all" data-enabled="true" ${allEnabled ? 'disabled' : ''}>一键全开</button><button type="button" class="button small" data-gh-action="aa-toggle-all" data-enabled="false" ${noneEnabled ? 'disabled' : ''}>一键全关</button>${summary.enabledPendingCount > 0 ? `<button type="button" class="button primary small" data-gh-action="aa-apply-pending">${c.icon('check-circle')}立即自动审批现有待办 (${summary.enabledPendingCount})</button>` : ''}<button type="button" class="button small" data-gh-action="aa-refresh">刷新</button></div></div>`;

    const groupsHtml = data.groups.map((group) => {
      const gEnabled = group.rules.filter((r) => r.enabled).length;
      const gAllOn = gEnabled === group.rules.length;
      const gAllOff = gEnabled === 0;
      const rulesHtml = group.rules.map((r) => `<div class="gh-aa-rule ${r.enabled ? 'is-enabled' : ''}" data-approval-type="${c.escape(r.approvalType)}" data-scope-id="${c.escape(r.scopeId)}"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>${c.escape(r.title)}</h3><span class="gh-aa-badge is-scope">${c.escape(r.scopeLabel)}</span><span class="gh-aa-badge ${r.isAdminGlobal ? 'is-admin' : 'is-role'}">${c.escape(r.roleLabel)}</span>${r.pendingCount > 0 ? `<span class="gh-aa-badge is-pending">待审 ${r.pendingCount}</span>` : ''}</div><p class="gh-aa-rule-desc">${c.escape(r.description)} <a class="gh-aa-link" href="${c.escape(r.linkUrl)}">前往查看 →</a></p><form class="gh-aa-note-form" data-approval-type="${c.escape(r.approvalType)}" data-scope-id="${c.escape(r.scopeId)}"><input class="form-input gh-aa-note-input" name="note" maxlength="200" value="${c.escape(r.note || '')}" placeholder="可选：自定义自动审批备注（默认附加「自动审批」标识）" aria-label="${c.escape(r.title)} 自动审批备注"><button type="submit" class="button small">保存备注</button></form></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${r.enabled ? 'true' : 'false'}" class="gh-switch ${r.enabled ? 'is-on' : ''}" data-gh-action="aa-toggle" data-approval-type="${c.escape(r.approvalType)}" data-scope-id="${c.escape(r.scopeId)}" data-title="${c.escape(r.title + ' · ' + r.scopeLabel)}"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${r.enabled ? '已开启' : '已关闭'}</span></button>${r.enabled && r.pendingCount > 0 ? `<button type="button" class="button small gh-aa-apply-one" data-gh-action="aa-apply-rule" data-approval-type="${c.escape(r.approvalType)}" data-scope-id="${c.escape(r.scopeId)}">立即处理 (${r.pendingCount})</button>` : ''}</div></div>`).join('');
      return `<section class="gh-box gh-aa-group"><header class="gh-aa-group-head"><div><h2>${c.icon(group.icon || 'shield-check')}${c.escape(group.label)}<span class="count">${gEnabled}/${group.rules.length}</span></h2><p>${c.escape(group.description)}</p></div>${group.rules.length > 1 ? `<div class="gh-aa-group-actions"><button type="button" class="button small" data-gh-action="aa-toggle-all" data-group-key="${c.escape(group.key)}" data-enabled="true" ${gAllOn ? 'disabled' : ''}>本组全开</button><button type="button" class="button small" data-gh-action="aa-toggle-all" data-group-key="${c.escape(group.key)}" data-enabled="false" ${gAllOff ? 'disabled' : ''}>本组全关</button></div>` : ''}</header><div class="gh-aa-rule-list">${rulesHtml}</div></section>`;
    }).join('');

    return `<section class="gh-aa-wrap">${heading}${toolbar}${groupsHtml}<p id="gh-aa-feedback" class="gh-setting-feedback" role="status"></p></section>`;
  }
  function developerSettings(c) {
    const username = c.session?.user?.username || 'polar-lab';
    if (!c.onServer || !c.session?.user) {
      return `<h1 class="gh-settings-title">开发者设置</h1>${panel(empty(c, '演示模式不支持访问令牌', '请连接服务器并登录后在设置中管理个人访问令牌。', 'lock'))}`;
    }
    const cacheKey = String(c.session.user.id || 'me');
    const result = loadCached(c, cacheKey, 'tokens', tokenCache);
    const createdBanner = lastCreatedToken
      ? `<section class="gh-box gh-token-card gh-token-minted"><div><strong>${c.icon('check-circle')}新访问令牌已生成</strong><p class="gh-aa-rule-desc">请立即复制并妥善保存此访问令牌，离开或刷新页面后将不再显示明文。</p></div><div class="gh-token-copy-row"><input class="form-input mono" id="gh-new-token-value" readonly value="${c.escape(lastCreatedToken)}" aria-label="新访问令牌"><button type="button" class="button" data-gh-action="copy-token">${c.icon('copy')}复制令牌</button></div></section>`
      : '';
    const tokensList = result.loading
      ? '<div class="gh-loading" role="status">正在加载访问令牌…</div>'
      : result.error
        ? panel(empty(c, '无法加载访问令牌', result.error, 'lock'))
        : (result.data?.tokens?.length
            ? `<section class="gh-box gh-aa-group"><header class="gh-aa-group-head"><div><h2>${c.icon('lock')}已生成的个人访问令牌<span class="count">${result.data.tokens.length}</span></h2><p>用于 Git HTTPS 克隆推送与 API 认证，不再使用的令牌请及时撤销。</p></div></header><div class="gh-aa-rule-list">${result.data.tokens.map((t) => `<div class="gh-aa-rule"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>${c.escape(t.name)}</h3></div><p class="gh-aa-rule-desc">创建于 ${c.escape(c.relativeTime ? c.relativeTime(t.created_at) : t.created_at)}</p></div><div class="gh-aa-rule-ctrl"><button type="button" class="button small" data-gh-action="revoke-token" data-token-id="${c.escape(t.id)}">撤销</button></div></div>`).join('')}</div></section>`
            : panel(empty(c, '暂无已生成的个人访问令牌', '可在上方输入名称生成你的第一个 Git 个人访问令牌。', 'lock')));
    return `<h1 class="gh-settings-title">开发者设置</h1><p class="gh-aa-intro">生成并管理用于 Git HTTPS 克隆推送及 API 访问的个人访问令牌。你的 Git 用户名：<strong>${c.escape(username)}</strong>。如需让 Claude、Cursor、Codex、Antigravity 等 AI 助手安全操作你的网站业务，请前往 <a class="gh-aa-link" href="#/settings/mcp">AI / MCP 接入</a> 生成专用隔离令牌。</p>${createdBanner}<form id="gh-token-form" class="gh-box gh-token-card"><label class="field">新建个人访问令牌（名称）<input class="form-input" name="name" required maxlength="100" placeholder="例如：主力工作站 / CI 脚本"></label><div><button class="button primary" type="submit">${c.icon('lock')}生成访问令牌</button></div></form>${tokensList}`;
  }
  function buildMcpClientSnippet(tab, endpointUrl, tokenText) {
    if (tab === 'claude') {
      return `claude mcp add --transport http gitpolar "${endpointUrl}" --header "Authorization: Bearer ${tokenText}"`;
    }
    if (tab === 'codex') {
      return `[mcp_servers.gitpolar]\nurl = "${endpointUrl}"\nhttp_headers = { "Authorization" = "Bearer ${tokenText}" }`;
    }
    return JSON.stringify(
      {
        mcpServers: {
          gitpolar: {
            url: endpointUrl,
            headers: {
              Authorization: `Bearer ${tokenText}`,
            },
          },
        },
      },
      null,
      2,
    );
  }
  function mcpSettingsPanel(c) {
    if (!c.onServer || !c.session?.user) {
      return `<h1 class="gh-settings-title">AI / MCP 接入</h1>${panel(empty(c, '演示模式不支持个人 MCP', '请连接服务器并登录后在设置中生成个人 MCP 令牌。', 'copilot'))}`;
    }
    const cacheKey = String(c.session.user.id || 'me');
    const result = loadCached(c, cacheKey, 'me/mcp-tokens', mcpTokenCache);
    const data = result.data || {};
    const endpointUrl = data.endpointUrl || `${location.origin}/mcp`;
    const scopes = Array.isArray(data.scopes) ? data.scopes : [];
    const tokens = Array.isArray(data.tokens) ? data.tokens : [];
    const audits = Array.isArray(data.recentAudit) ? data.recentAudit : [];
    const sampleToken = lastCreatedMcpToken || 'gpu_mcp_粘贴你生成的个人令牌';
    const snippet = buildMcpClientSnippet(mcpConfigTab, endpointUrl, sampleToken);
    const canSerialWrite = scopes.some((s) => s.id === 'serial:write');

    const groupedScopes = [];
    const groupMap = new Map();
    for (const sc of scopes) {
      const gName = sc.group || '通用权限';
      if (!groupMap.has(gName)) {
        const list = [];
        groupMap.set(gName, list);
        groupedScopes.push([gName, list]);
      }
      groupMap.get(gName).push(sc);
    }

    const mintedCard = lastCreatedMcpToken
      ? `<section class="gh-box gh-token-card gh-token-minted"><div><strong>${c.icon('check-circle')}新个人 MCP 令牌已生成（仅显示一次）</strong><p class="gh-aa-rule-desc">请立即复制令牌或下方已自动填入令牌的客户端配置；离开或刷新后将无法再次查看明文。</p></div><div class="gh-token-copy-row"><input class="form-input mono" id="gh-new-mcp-token-value" readonly value="${c.escape(lastCreatedMcpToken)}" aria-label="新个人 MCP 令牌"><button type="button" class="button primary" data-gh-action="copy-mcp-token">${c.icon('copy')}复制令牌</button></div></section>`
      : '';

    const configGuideCard = `<section class="gh-box gh-mcp-guide-card"><header class="gh-aa-group-head"><div><h2>${c.icon('copilot')}一键接入 AI 客户端</h2><p>MCP 端点地址：<code class="mono">${c.escape(endpointUrl)}</code>（仅接受 <code class="mono">gpu_mcp_</code> 个人隔离令牌）</p></div><div class="gh-aa-group-actions"><button type="button" class="button small" data-gh-action="copy-mcp-endpoint" data-endpoint="${c.escape(endpointUrl)}">${c.icon('copy')}复制端点 URL</button><button type="button" class="button small" data-gh-action="mcp-refresh">${c.icon('sync')}刷新</button></div></header><div class="gh-mcp-guide-body"><div class="gh-mcp-tabs" role="tablist" aria-label="AI 客户端配置格式"><button type="button" class="gh-mcp-tab ${mcpConfigTab === 'json' ? 'is-active' : ''}" data-gh-action="mcp-tab" data-tab="json">Cursor / Antigravity / Claude Desktop (JSON)</button><button type="button" class="gh-mcp-tab ${mcpConfigTab === 'claude' ? 'is-active' : ''}" data-gh-action="mcp-tab" data-tab="claude">Claude Code CLI</button><button type="button" class="gh-mcp-tab ${mcpConfigTab === 'codex' ? 'is-active' : ''}" data-gh-action="mcp-tab" data-tab="codex">OpenAI Codex (TOML)</button></div><pre class="gh-mcp-pre mono" id="gh-mcp-snippet">${c.escape(snippet)}</pre><div class="gh-mcp-snippet-actions"><button type="button" class="button" data-gh-action="copy-mcp-snippet">${c.icon('copy')}复制当前客户端配置</button>${!c.session?.user?.agency && !c.session?.user?.personalOnly ? `<a class="button" href="/serial/">${c.icon('graph')}打开 standrobot串口 桥接</a>` : ''}</div></div></section>`;

    const createFormCard = result.loading && !scopes.length
      ? '<div class="gh-loading" role="status">正在加载个人 MCP 权限配置…</div>'
      : result.error
        ? panel(empty(c, '无法加载个人 MCP 设置', result.error, 'copilot'))
        : `<form id="gh-mcp-token-form" class="gh-box gh-token-card"><div class="gh-mcp-form-head"><div><h2>${c.icon('plus')}签发新的个人 MCP 令牌</h2><p class="gh-aa-rule-desc">所有操作均严格限制在<strong>你本人账号的实时职务权限 ∩ 下方勾选的权限范围</strong>内；已物理隔离改 UI、改网站代码、管理后台与远程固件烧录。</p></div><div class="gh-aa-group-actions"><button type="button" class="button small" data-gh-action="mcp-preset-scopes" data-preset="recommended">推荐默认（串口只读）</button><button type="button" class="button small" data-gh-action="mcp-preset-scopes" data-preset="readonly">仅只读</button><button type="button" class="button small" data-gh-action="mcp-preset-scopes" data-preset="all">全选</button></div></div><div class="gh-mcp-form-grid"><label class="field">令牌名称<input class="form-input" name="name" required maxlength="100" placeholder="例如：我的 Cursor / Claude / Antigravity"></label><label class="field">令牌有效期<select class="form-input" name="expiresInDays"><option value="90" selected>90 天（推荐）</option><option value="30">30 天</option><option value="180">180 天</option><option value="365">365 天</option><option value="">长期有效（直至手动撤销）</option></select></label></div><div class="gh-mcp-scope-groups">${groupedScopes.map(([groupTitle, items]) => `<div class="gh-mcp-scope-group"><h3>${c.escape(groupTitle)}</h3><div class="gh-mcp-scope-list">${items.map((sc) => `<label class="gh-mcp-scope-item ${sc.optionalHighRisk ? 'is-high-risk' : ''}"><input type="checkbox" name="scopes" value="${c.escape(sc.id)}" data-default-on="${sc.defaultOn ? '1' : '0'}" data-readonly="${sc.id.endsWith(':read') ? '1' : '0'}" ${sc.defaultOn ? 'checked' : ''}><div><div class="gh-mcp-scope-title"><strong>${c.escape(sc.label)}</strong><code class="mono">${c.escape(sc.id)}</code>${sc.optionalHighRisk ? '<span class="gh-aa-badge is-pending">需单独勾选 · 默认关闭</span>' : ''}</div><p>${c.escape(sc.description)}</p></div></label>`).join('')}</div></div>`).join('')}</div><div><button class="button primary" type="submit">${c.icon('copilot')}生成个人 MCP 令牌</button></div></form>`;

    const tokensCard = result.loading && !tokens.length
      ? ''
      : tokens.length
        ? `<section class="gh-box gh-aa-group gh-mcp-tokens-box"><header class="gh-aa-group-head"><div><h2>${c.icon('lock')}我的个人 MCP 令牌<span class="count">${tokens.length}</span></h2><p>随时可暂停、切换串口发送权限或立即撤销；撤销后 AI 客户端立即无法继续调用。</p></div></header><div class="gh-aa-rule-list">${tokens.map((t) => {
            const hasSerialTx = Array.isArray(t.scopes) && t.scopes.includes('serial:write');
            const statusBadge = t.expired
              ? '<span class="gh-aa-badge is-pending">已过期</span>'
              : t.enabled
                ? '<span class="gh-aa-badge is-role">生效中</span>'
                : '<span class="gh-aa-badge is-scope">已暂停</span>';
            const serialBadge = hasSerialTx
              ? '<span class="gh-aa-badge is-pending">已允许串口发送</span>'
              : '<span class="gh-aa-badge is-scope">串口只读</span>';
            return `<div class="gh-aa-rule ${t.enabled && !t.expired ? 'is-enabled' : ''}"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>${c.escape(t.name)}</h3><code class="mono">${c.escape(t.tokenPrefix)}</code>${statusBadge}${canSerialWrite ? serialBadge : ''}</div><p class="gh-aa-rule-desc">已授权 ${Array.isArray(t.scopes) ? t.scopes.length : 0} 项范围 · 创建于 ${c.escape(c.relativeTime ? c.relativeTime(t.createdAt) : t.createdAt)}${t.expiresAt ? ` · 到期 ${c.escape(t.expiresAt.slice(0, 10))}` : ' · 长期有效'}${t.lastUsedAt ? ` · 最近调用 ${c.escape(c.relativeTime ? c.relativeTime(t.lastUsedAt) : t.lastUsedAt)}` : ' · 尚未调用'}</p></div><div class="gh-aa-actions">${canSerialWrite && !t.expired ? `<button type="button" class="button small" data-gh-action="mcp-toggle-serial-tx" data-token-id="${c.escape(t.id)}" data-scopes='${c.escape(JSON.stringify(t.scopes || []))}' data-has-tx="${hasSerialTx ? '1' : '0'}">${hasSerialTx ? '关闭串口发送' : '开启串口发送'}</button>` : ''}${!t.expired ? `<button type="button" class="button small" data-gh-action="mcp-toggle-token" data-token-id="${c.escape(t.id)}" data-enabled="${t.enabled ? '1' : '0'}">${t.enabled ? '暂停' : '启用'}</button>` : ''}<button type="button" class="button small" data-gh-action="mcp-revoke-token" data-token-id="${c.escape(t.id)}">撤销</button></div></div>`;
          }).join('')}</div></section>`
        : panel(empty(c, '尚未生成个人 MCP 令牌', '在上方勾选所需权限并点击「生成个人 MCP 令牌」，即可连接你的 AI 编程或对话客户端。', 'copilot'));

    const auditCard = audits.length
      ? `<section class="gh-box gh-aa-group"><header class="gh-aa-group-head"><div><h2>${c.icon('history')}近期 AI 调用审计记录<span class="count">${audits.length}</span></h2><p>透明记录你名下个人 MCP 令牌的最近操作，不含其他成员记录。</p></div></header><div class="gh-aa-rule-list">${audits.map((a) => `<div class="gh-aa-rule"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><strong>${c.escape(a.toolName || a.method)}</strong><span class="gh-aa-badge ${a.status === 'ok' ? 'is-role' : 'is-pending'}">${c.escape(a.status === 'ok' ? '成功' : a.status === 'denied' ? '权限拦截' : '失败')}</span><span class="gh-aa-badge is-scope">${c.escape(a.tokenName)}</span></div><p class="gh-aa-rule-desc">${c.escape(a.detail || '')} · ${c.escape(c.relativeTime ? c.relativeTime(a.createdAt) : a.createdAt)}</p></div></div>`).join('')}</div></section>`
      : '';

    return `<h1 class="gh-settings-title">AI / MCP 接入</h1><p class="gh-aa-intro">为已注册账号签发专属 Model Context Protocol（MCP）令牌，让 AI 助手在你的权限范围内代为发任务、发消息、提采购、发考试、查资料与读串口，同时物理隔离一切修改网站 UI/后端代码与管理后台的操作。</p>${mintedCard}${configGuideCard}${createFormCard}${tokensCard}${auditCard}`;
  }
  function notificationSettingsPanel(c) {
    const appInfo = readAndroidBridgeInfo();
    const cacheKey = String(c.session?.user?.id || 'me');
    const prefResult = c.onServer && c.session?.user
      ? loadCached(c, cacheKey, 'notifications/settings', notifSettingsCache)
      : { data: { feishuNotifyEnabled: true, feishuBound: true, feishuReason: '', feishuBotConfigured: true, androidAppOnline: Boolean(appInfo?.pushConnected) } };
    const pref = prefResult.data || { feishuNotifyEnabled: true, feishuBound: false, feishuReason: '', feishuBotConfigured: true, androidAppOnline: false };

    const notifOn = Boolean(appInfo && appInfo.notificationsEnabled && appInfo.bgPushEnabled !== false);
    const batteryOn = Boolean(appInfo && appInfo.batteryUnrestricted);
    const feishuOn = pref.feishuNotifyEnabled !== false;
    const oemBrand = appInfo?.oemBrand || '';

    const notifStatusDesc = appInfo
      ? (appInfo.legacyBridge
          ? '请先升级至最新 Android 客户端以读取系统通知状态，点击右侧可跳转系统通知设置页。'
          : (notifOn
              ? `当前状态：系统通知与后台实时推送已开启（${c.escape(appInfo.pushStatus || '运行中')}）。点击可跳转系统应用通知设置。`
              : '当前状态：系统通知权限尚未开启或已被静音。点击开关立即跳转至手机系统「应用通知设置」开启横幅、响铃与角标。'))
      : '开启手机端系统通知栏横幅提醒、声音与桌面未读角标（请在 Android 客户端中点击此开关以跳转手机系统通知设置）。';

    const batteryStatusDesc = appInfo
      ? (appInfo.legacyBridge
          ? '请先升级至最新 Android 客户端以检测省电策略状态，点击右侧可跳转后台耗电设置页。'
          : (batteryOn
              ? '当前状态：已允许后台无限制运行（已忽略电池优化）。点击可跳转系统耗电管理查看或调整自启动权限。'
              : '当前状态：受系统省电限制，息屏后后台通知长连接可能被冻结。点击开关立即跳转至「后台电源耗电管理 / 省电策略」设为允许一切后台行为（无限制）。'))
      : '将手机端省电策略设为「无限制 / 允许完全后台行为」，防止息屏后系统切断通知长连接（请在 Android 客户端中点击跳转对应设置）。';

    const feishuStatusDesc = `开启后，其余站内通知（任务、Issue、仓库动态、采购进度、职务指派、@提及）及站内私信产生时，若检测到你的 Android 客户端处于后台离线状态，将自动通过飞书机器人补发通知卡片；App 后台在线时仅弹手机状态栏通知，不重复推送飞书。${
      prefResult.loading
        ? ''
        : !pref.feishuBound && pref.feishuReason
          ? `（提示：${c.escape(pref.feishuReason)}）`
          : ''
    }`;

    const switchesCard = `<section class="gh-box gh-aa-group"><header class="gh-aa-group-head"><div><h2>${c.icon('bell')}通知权限与飞书离线补发设置</h2><p>管理客户端系统通知权限、后台电源无限制运行策略，以及 App 后台离线时的飞书机器人自动补发。</p></div></header><div class="gh-aa-rule-list"><div class="gh-aa-rule ${notifOn ? 'is-enabled' : ''}" data-setting="notif-permission"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>通知开关</h3><span class="gh-aa-badge is-scope">点击跳转系统设置</span></div><p class="gh-aa-rule-desc">${notifStatusDesc}</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${notifOn ? 'true' : 'false'}" class="gh-switch ${notifOn ? 'is-on' : ''}" data-gh-action="notif-jump-permission"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${appInfo ? (notifOn ? '已开启' : '去开启') : '客户端设置'}</span></button></div></div><div class="gh-aa-rule ${batteryOn ? 'is-enabled' : ''}" data-setting="battery-unrestricted"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>后台电源耗电管理（允许一切后台行为）</h3><span class="gh-aa-badge is-scope">点击跳转系统设置</span></div><p class="gh-aa-rule-desc">${batteryStatusDesc}</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${batteryOn ? 'true' : 'false'}" class="gh-switch ${batteryOn ? 'is-on' : ''}" data-gh-action="notif-jump-battery"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${appInfo ? (batteryOn ? '已开启' : '去开启') : '客户端设置'}</span></button></div></div><div class="gh-aa-rule ${feishuOn ? 'is-enabled' : ''}" data-setting="feishu-fallback"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>接收飞书通知</h3><span class="gh-aa-badge ${pref.feishuBound ? 'is-role' : 'is-pending'}">${prefResult.loading ? '同步中' : pref.feishuBound ? '已绑定飞书' : '未绑定飞书'}</span></div><p class="gh-aa-rule-desc">${feishuStatusDesc}</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${feishuOn ? 'true' : 'false'}" class="gh-switch ${feishuOn ? 'is-on' : ''}" data-gh-action="notif-toggle-feishu" ${prefResult.loading ? 'disabled' : ''}><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${feishuOn ? '已开启' : '已关闭'}</span></button></div></div></div></section>`;

    const oemItems = [
      ['小米 / 澎湃OS', '小米 / 澎湃 OS（HyperOS / MIUI）：从屏幕底部上滑停顿进入「最近任务」→ 长按（或下拉）Gitpolar 卡片 → 点击「锁形图标」完成锁定。'],
      ['OPPO / 一加 / 真我', 'OPPO / 一加 / 真我（ColorOS）：进入「最近任务」多任务界面 → 点击 Gitpolar 卡片右上角「⋮」菜单 → 选择「锁定」。'],
      ['华为 / 鸿蒙', '华为 / 鸿蒙 & 荣耀（HarmonyOS / MagicOS）：进入「最近任务」界面 → 将 Gitpolar 卡片向下拉动松手，卡片顶部出现「小锁图标」即已锁定。'],
      ['vivo / iQOO', 'vivo / iQOO（OriginOS）：进入「最近任务」界面 → 点击 Gitpolar 卡片顶部应用名称右侧箭头 → 选择「锁定后台」。'],
    ];
    const lockTipCard = `<section class="gh-box gh-keepalive-tip" role="note" aria-label="后台锁定提示"><h2>${c.icon('pin')}后台锁定提示（防止一键清理误杀后台）</h2><p>即使已开启通知与无限制后台耗电，在手机多任务视图点击「一键清理 / 全部清除」仍可能直接杀掉应用进程（进程离线期间若已开启上方「接收飞书通知」，系统会自动改由飞书机器人为你补发提醒）。如需保持手机状态栏实时原生推送，建议将 Gitpolar 加入<strong>后台任务锁定</strong>：</p><ul>${oemItems.map(([brand, text]) => `<li class="${oemBrand && (oemBrand === brand || (brand === '华为 / 鸿蒙' && oemBrand === '荣耀')) ? 'is-current-oem' : ''}">${c.escape(text)}</li>`).join('')}</ul></section>`;

    const actionsBar = `<section class="gh-box gh-app-settings-actions"><a class="button primary" href="/notifications/">${c.icon('inbox')}打开通知中心</a>${appInfo ? `<button type="button" class="button" data-gh-action="app-test-notify">${c.icon('bell')}发送测试通知</button><button type="button" class="button" data-gh-action="app-open-keepalive">${c.icon('shield-check')}自启动管理设置</button>` : `<a class="button" href="/app/">${c.icon('download')}下载 Android 客户端</a>`}</section>`;
    const inboxPreview = c.onServer && canTeam(c) && window.GitpolarCollab?.inbox ? `<div style="margin-top:16px">${window.GitpolarCollab.inbox(c, true)}</div>` : '';

    return `<h1 class="gh-settings-title">通知设置</h1><p class="gh-aa-intro">配置手机端状态栏实时推送权限、后台耗电管理及离线飞书机器人补发规则。</p>${switchesCard}${lockTipCard}${actionsBar}${inboxPreview}`;
  }
  function settings(c, section = 'appearance') {
    current = c;
    if (section === 'profile') {
      location.replace('#/profile/edit');
      return '';
    }
    const isAgency = Boolean(c.session?.user?.agency);
    const inAndroidApp = Boolean(readAndroidBridgeInfo());
    const options = [
      ['appearance', 'gear', '外观设置'],
      ['mcp', 'copilot', 'AI / MCP 接入'],
      ...(!isAgency
        ? [
            ['tokens', 'lock', '开发者设置'],
            ['auto-approval', 'shield-check', '自动审批'],
            ['notifications', 'inbox', '通知设置'],
          ]
        : []),
      ...(inAndroidApp || section === 'app' ? [['app', 'sliders', '应用与 Dock 栏']] : []),
    ];
    const activeSection = options.some(([key]) => key === section) ? section : 'appearance';
    const content =
      activeSection === 'appearance'
        ? appearanceSettings(c)
        : activeSection === 'mcp'
          ? mcpSettingsPanel(c)
          : activeSection === 'auto-approval'
            ? autoApprovalPanel(c, { embeddedInProfile: false })
            : activeSection === 'tokens'
              ? developerSettings(c)
              : activeSection === 'app'
                ? appSettingsPanel(c)
                : notificationSettingsPanel(c);
    return `<div class="gh-settings-wrap"><header class="gh-settings-head">${c.icon('gear', 24)}<div><strong>设置</strong><span>统一管理外观设置、AI / MCP 接入、开发者设置、自动审批与通知设置</span></div></header><div class="gh-settings-layout"><aside><nav>${options.map(([key, sym, label]) => `<a href="#/settings/${key}" ${activeSection === key ? 'aria-current="page"' : ''}>${c.icon(sym)}${label}</a>`).join('')}</nav></aside><main>${content}</main></div></div>`;
  }
  const queryFields = [
    ['is', '类型', {issue:'问题', pr:'合并请求', open:'未关闭', closed:'已关闭', merged:'已合并'}],
    ['state', '状态', {open:'未关闭', closed:'已关闭', merged:'已合并'}],
    ['author', '作者', {'@me':'我'}], ['assignee', '负责人', {'@me':'我'}], ['label', '标签', {}],
    ['created', '创建时间', {'>week':'近一周'}],
    ['sort', '排序', {'created-desc':'最新优先', 'created-asc':'最早优先'}],
  ];
  // 网址沿用既有语法，搜索框同时接受中英文筛选条件。
  function queryText(query, chinese) {
    return query.replace(/([^\s:：]+)[:：]([^\s]+)/g, (token, name, value) => {
      const field = queryFields.find(([key, caption]) => name === key || name === caption);
      if (!field) return token;
      const [key, caption, values] = field;
      const choice = Object.entries(values).find(([id, text]) => value === id || value === text);
      return chinese ? caption + '：' + (choice?.[1] ?? value) : key + ':' + (choice?.[0] ?? value);
    });
  }
  function listQuery(kind, repoName = '') {
    const params = new URLSearchParams(location.hash.split('?')[1]);
    const q = params.has('q') ? queryText(params.get('q'), false) : `is:${kind === 'issues' ? 'issue' : 'pr'} state:open`;
    const parts = q.trim().split(/\s+/).filter(Boolean);
    const state = parts.find((t) => /^(state|is):(open|closed|merged)$/.test(t))?.split(':')[1] || '';
    const author = parts.find((t) => t.startsWith('author:'))?.slice(7);
    const assignee=parts.find(t=>t.startsWith('assignee:'))?.slice(9),label=parts.find(t=>t.startsWith('label:'))?.slice(6);
    const sort = parts.find((t) => t.startsWith('sort:'))?.slice(5) || 'created-desc';
    const terms = parts.filter((t) => !/^(is|state|author|assignee|label|sort|created):/.test(t)).map((t) => t.toLowerCase());
    const href = repoName ? '#/repos/' + encodeURIComponent(repoName) + '/' + kind : '#/' + kind;
    const link = (token, value) => {
      const next = parts.filter((t) => !t.startsWith(token + ':') && !(token === 'state' && /^is:(open|closed|merged)$/.test(t)));
      if (value) next.push(token + ':' + value);
      return href + '?' + new URLSearchParams({q:next.join(' '),...(params.get('density') === 'compact' ? {density:'compact'} : {})});
    };
    return {q, state, author, assignee, label, sort, terms, href, link, compact:params.get('density') === 'compact', recent:parts.includes('created:>week')};
  }
  function issuePage(c, repoName = '') {
    current = c;
    const query = listQuery('issues', repoName), me = c.session?.user?.username;
    const items = c.tickets.filter((t) => t.kind === 'issues' && (!repoName || t.repo === repoName));
    const author = query.author === '@me' ? me : query.author;
    const filtered = items.filter((t) => (!query.state || t.state === query.state) && (!author || t.author === author) && (!query.assignee || t.assignees?.includes(query.assignee==='@me'?me:query.assignee)) && (!query.label || t.labels?.some(l=>l.toLowerCase()===query.label.toLowerCase())) && (!query.recent || new Date(t.updatedAt || t.createdAt) >= Date.now() - 7*86400000) && query.terms.every((word) => `${t.title} #${t.id} ${t.repo}`.toLowerCase().includes(word)));
    filtered.sort((a,b) => (a.updatedAt || '').localeCompare(b.updatedAt || '') * (query.sort === 'created-asc' ? 1 : -1));
    const count = (state) => items.filter((t) => t.state === state).length;
    const authors = Array.from(new Set(items.map((t) => t.author))).sort();
    const authorMenu = `<details class="gh-list-filter"><summary>作者 ${c.icon('chevron-down',12)}</summary><nav aria-label="按作者筛选"><a href="${c.escape(query.link('author',''))}">所有人</a>${authors.map((name) => `<a href="${c.escape(query.link('author',name))}">${c.avatar(name,'small')}${c.escape(name)}</a>`).join('')}</nav></details>`;
    const created = query.href + '?' + new URLSearchParams({q:'is:issue state:open author:@me'});
    const recent = query.href + '?' + new URLSearchParams({q:'is:issue created:>week sort:created-desc'});
    return `<div class="gh-issues-layout"><aside class="gh-issue-sidebar"><nav aria-label="问题筛选条件"><a href="${query.href}" ${!query.author && !query.assignee && !query.recent ? 'aria-current="page"' : ''}>${c.icon('issue-opened')}问题</a><a href="${created}" ${query.author === '@me' ? 'aria-current="page"' : ''}>${c.icon('person')}我创建的</a><a href="${query.href}?q=is%3Aissue%20state%3Aopen%20assignee%3A%40me" ${query.assignee === '@me' ? 'aria-current="page"' : ''}>${c.icon('check-circle')}指派给我</a><a href="${recent}" ${query.recent ? 'aria-current="page"' : ''}>${c.icon('history')}最近动态</a>${c.onServer ? `<a href="/issues/${repoName ? '#list?repo=' + encodeURIComponent(repoName) : ''}">${c.icon('globe')}独立 Issue 中心</a>` : ''}</nav>${repoName ? `<hr><nav>${[['projects','project','项目'],['wiki','book','文档']].map(([key,icon,label]) => `<a href="${c.repoHref(repoName,key)}">${c.icon(icon)}${label}</a>`).join('')}</nav>` : ''}</aside><section class="gh-issues-main"><header class="gh-feed-head"><h1>问题</h1>${c.repos.length && c.session?.user ? `<button class="button primary" data-action="new-issue" data-repo="${c.escape(repoName)}">新建问题</button>` : ''}</header><form id="gh-list-search" class="gh-list-search" data-href="${query.href}"><input class="form-input" type="search" name="q" aria-label="搜索问题" value="${c.escape(queryText(query.q, true))}"><button class="button" type="submit" aria-label="搜索问题">${c.icon('search')}</button></form><section class="gh-box${query.compact?' gh-compact-list':''}"><header class="gh-list-controls"><nav aria-label="按状态筛选问题"><a href="${c.escape(query.link('state','open'))}" ${query.state === 'open' ? 'aria-current="page"' : ''}>未关闭 <span class="count">${count('open')}</span></a><a href="${c.escape(query.link('state','closed'))}" ${query.state === 'closed' ? 'aria-current="page"' : ''}>已关闭 <span class="count">${count('closed')}</span></a></nav><div>${authorMenu}<label class="gh-list-sort">排序<select id="gh-list-sort" aria-label="问题排序"><option value="created-desc"${query.sort!=='created-asc'?' selected':''}>最新优先</option><option value="created-asc"${query.sort==='created-asc'?' selected':''}>最早优先</option></select></label><a class="gh-density" aria-label="${query.compact?'宽松':'紧凑'}显示密度" href="${c.escape(query.href+'?'+new URLSearchParams({q:query.q,density:query.compact?'comfortable':'compact'}))}">${c.icon('three-bars')}</a></div></header><ul class="list gh-issue-list" aria-label="问题">${filtered.map((t) => `<li><span class="gh-issue-symbol ${t.state}">${c.icon(t.state==='closed'?'issue-closed':'issue-opened',16)}</span><div><h2><a href="${c.repoHref(t.repo,'issues')}/${t.id}">${c.escape(t.title)}</a> ${(t.labels||[]).map(l=>`<a class="label" href="${c.escape(query.link('label',l))}">${c.escape(l)}</a>`).join(' ')}</h2><p>${repoName?'':c.escape(t.repo)}#${t.id} · <a href="${profileHref(c,'',t.author)}">${c.escape(t.author)}</a> 创建于${c.escape(t.updated)}</p></div></li>`).join('') || `<li class="gh-list-empty">${empty(c,'未找到结果','','issue-opened')}</li>`}</ul></section></section></div>`;
  }
  function pullPage(c, repoName = '') {
    current = c;
    const repo = c.repos.find((r) => r.name === repoName);
    const requests = albumPulls(c).filter((p) => !repoName || p.repo === repoName), query = listQuery('pulls',repoName);
    const author = query.author === '@me' ? c.session?.user?.username : query.author;
    const filtered = requests.filter((p) => (!query.state || (query.state === 'closed' ? p.state !== 'open' : p.state === query.state)) && (!author || p.author === author) && query.terms.every((word) => `${p.title} ${p.repo} #${p.number}`.toLowerCase().includes(word)));
    return `<div class="gh-pulls-page"><header class="gh-feed-head"><h1>合并请求</h1>${repo?.kind==='album'?`<a class="button primary" href="/albums/?repo=${encodeURIComponent(repoName)}#/pulls">相册投稿</a>`:c.canContribute()?repo?`<a class="button primary" href="${c.repoHref(repo.name,'pulls')}/new">新建合并请求</a>`:`<details class="gh-list-filter"><summary class="button primary">新建合并请求</summary><nav>${c.repos.map(r=>`<a href="${r.kind==='album'?'/albums/?repo='+encodeURIComponent(r.name)+'#/pulls':c.repoHref(r.name,'pulls')+'/new'}">${c.escape(r.name)}</a>`).join('')}</nav></details>`:''}</header><form id="gh-list-search" class="gh-list-search" data-href="${query.href}"><input class="form-input" type="search" name="q" aria-label="搜索合并请求" value="${c.escape(queryText(query.q, true))}"><button class="button" type="submit" aria-label="搜索合并请求">${c.icon('search')}</button></form>${panel(`<header class="gh-list-controls"><nav aria-label="按状态筛选合并请求"><a href="${c.escape(query.link('state','open'))}" ${query.state==='open'?'aria-current="page"':''}>${c.icon('git-pull-request')} ${requests.filter((p) => p.state === 'open').length} 个未关闭</a><a href="${c.escape(query.link('state','closed'))}" ${query.state==='closed'?'aria-current="page"':''}>${requests.filter((p) => p.state !== 'open').length} 个已关闭</a></nav></header>${filtered.length ? filtered.map((p) => `<a class="gh-pull-row" href="${pullHref(c,p)}"><span class="gh-pull-symbol ${p.state}">${c.icon(p.state==='merged'?'git-merge':'git-pull-request',20)}</span><span><strong>${c.escape(p.title)}</strong><small>${c.escape(p.repo)} #${p.number} · ${c.escape(p.author)} · ${p.createdAt.slice(0,10)}</small></span><span class="label">${c.escape(label(p.state))}</span></a>`).join('') : empty(c,'没有符合条件的合并请求','','git-pull-request')}`)}</div>`;
  }
  function repositoryOverview(c, repo, tab) {
    current = c;
    const ref = repo.defaultBranch;
    if (repo.empty) return empty(c, '仓库为空', '');
    const result = loadCached(c, 'files:' + repo.name + ':' + repo.commit.oid, 'repos/' + repo.name + '/files?' + new URLSearchParams({ref}), requestCache);
    if (result.loading) return '<p class="gh-loading" role="status">正在加载仓库…</p>';
    if (result.error) return panel(empty(c,'无法加载仓库',result.error));
    const files = result.data.files;
    const fileLink = (path) => c.repoHref(repo.name,'code',ref,path);
    if (tab === 'wiki') return `<header class="page-head"><h1>文档</h1></header>${panel(`<div class="markdown"><h2>${c.escape(repo.name)}</h2><p>${c.escape(repo.description)}</p><ul>${files.filter((f) => /\.md$/i.test(f.path)).map((f) => `<li><a href="${c.escape(fileLink(f.path))}">${c.escape(f.path)}</a></li>`).join('') || '<li>尚未提交 Markdown 文档。</li>'}</ul></div>`)}`;
    const issues = c.tickets.filter((t) => t.repo === repo.name);
    return `<header class="page-head"><h1>活跃度</h1></header><div class="insight-grid">${[['已合并的请求',albumPulls(c).filter(p=>p.repo===repo.name&&p.state==='merged').length],['未关闭的问题',issues.filter((t) => t.state==='open').length],['已关闭的问题',issues.filter((t) => t.state==='closed').length],['文件',files.length],['分支',repo.branchList.length]].map(([title,n]) => `<div class="panel insight-card"><span class="muted">${title}</span><strong>${n}</strong></div>`).join('')}</div><section class="panel markdown"><h2>最新动态</h2><p><a href="${c.repoHref(repo.name,'graph')}">${c.escape(repo.commit.message)}</a></p><p>${c.escape(repo.commit.authorName || repo.commit.author)} · ${c.escape(repo.updated)}</p><a class="button" href="${c.repoHref(repo.name,'graph')}">查看提交图</a></section>`;
  }
  function files(c) {
    current = c;
    return `<section class="gh-files"><div class="page-head"><div><h1>个人文件</h1><p>${c.escape(c.session?.user?.name || c.session?.user?.username || '')}</p></div></div>${c.workbench ? c.personalFiles() : empty(c, '个人文件不可用', '', 'file')}</section>`;
  }
  function pins(c) {
    const username = c.session?.user?.username || 'polar-lab',
      p = profileCache.get(username + (new URLSearchParams(location.hash.split('?')[1]).get('year') ? ':' + new URLSearchParams(location.hash.split('?')[1]).get('year') : ''))?.data;
    const chosen = p?.pins || [];
    c.openDialog(
      '管理置顶仓库',
      `<form id="gh-pins-form"><div class="gh-pin-choices">${c.repos.map((r) => `<label><input name="repo" type="checkbox" value="${c.escape(r.name)}" ${chosen.includes(r.name) ? 'checked' : ''}>${c.icon('repo')}${c.escape(r.name)}</label>`).join('')}</div><p id="gh-pin-feedback" role="status"></p><div class="dialog-actions"><button class="button primary" type="submit">保存置顶设置</button></div></form>`
    );
  }
  document.addEventListener('click', (e) => {
    for(const menu of document.querySelectorAll('.gh-list-filter[open]'))if(!menu.contains(e.target))menu.open=false;
  });
  document.addEventListener('keydown', (e) => {
    if(e.key==='Escape')for(const menu of document.querySelectorAll('.gh-list-filter[open]')){menu.open=false;menu.querySelector('summary').focus();}
  });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-gh-action]');
    if (!b || !current) return;
    const c = current,
      action = b.dataset.ghAction;
    if (action === 'pins') {
      pins(c);
      return;
    }
    b.disabled = true;
    try {
      if (action === 'appearance' || action === 'color') {
        const next =
          action === 'appearance'
            ? { preset: b.dataset.preset, colorMode: b.dataset.preset === 'github' ? 'light' : 'dark' }
            : { colorMode: b.dataset.mode };
        await A().save(next);
        c.notify('界面设置已保存');
      } else if (action === 'follow') {
        const username = b.dataset.username,
          old = profileCache.get(username).data;
        await c.api('profiles/' + username + '/follow', { method: old.isFollowing ? 'DELETE' : 'PUT' });
        profileCache.clear();
        requestCache.clear();
        c.rerender();
      } else if (action === 'aa-toggle') {
        const approvalType = b.dataset.approvalType,
          scopeId = b.dataset.scopeId ?? '',
          nextEnabled = b.getAttribute('aria-checked') !== 'true',
          title = b.dataset.title || '自动审批';
        const data = await c.api('me/auto-approvals', {
          method: 'PUT',
          body: { approvalType, scopeId, enabled: nextEnabled },
        });
        autoApprovalCache.set(String(c.session?.user?.id || 'me'), { data });
        profileCache.clear();
        c.rerender();
        c.notify(`${nextEnabled ? '已开启' : '已关闭'}「${title}」自动审批。`);
      } else if (action === 'aa-toggle-all') {
        const setAllEnabled = b.dataset.enabled === 'true';
        const groupKey = b.dataset.groupKey || '';
        const data = await c.api('me/auto-approvals', {
          method: 'PUT',
          body: { setAllEnabled, ...(groupKey ? { groupKey } : {}) },
        });
        autoApprovalCache.set(String(c.session?.user?.id || 'me'), { data });
        profileCache.clear();
        c.rerender();
        c.notify(setAllEnabled ? '已开启所选范围的自动审批。' : '已关闭所选范围的自动审批。');
      } else if (action === 'aa-apply-pending' || action === 'aa-apply-rule') {
        const body = action === 'aa-apply-rule'
          ? { approvalType: b.dataset.approvalType, scopeId: b.dataset.scopeId ?? '' }
          : {};
        const res = await c.api('me/auto-approvals/apply-pending', { method: 'POST', body });
        if (res.state) autoApprovalCache.set(String(c.session?.user?.id || 'me'), { data: res.state });
        else autoApprovalCache.clear();
        profileCache.clear();
        c.rerender();
        const msg = res.approvedTotal > 0
          ? `已自动审批通过 ${res.approvedTotal} 项待办${res.skippedTotal > 0 ? `，另有 ${res.skippedTotal} 项暂不满足条件已跳过` : ''}。`
          : (res.skippedTotal > 0 ? `当前 ${res.skippedTotal} 项暂不满足自动审批前置条件，已跳过。` : '当前没有可自动审批的待办项。');
        c.notify(msg);
      } else if (action === 'aa-refresh') {
        autoApprovalCache.clear();
        profileCache.clear();
        c.rerender();
      } else if (action === 'app-toggle-dock') {
        if (b.dataset.webOnly === 'true' || !readAndroidBridgeInfo()) {
          c.notify('底部悬浮 Dock 栏仅存在于 Android 客户端中，请在手机客户端内打开「设置 → 外观设置」切换。');
        } else if (typeof window.GitpolarAndroid?.setDockEnabled !== 'function') {
          c.notify('当前客户端版本暂不支持隐藏 Dock 栏，请点击「升级客户端」更新至 v1.0.6 及以上版本。');
          window.GitpolarAndroid?.checkUpdate?.();
        } else {
          const nextEnabled = b.getAttribute('aria-checked') !== 'true';
          window.GitpolarAndroid.setDockEnabled(nextEnabled);
          c.rerender();
          c.notify(nextEnabled ? '已显示底部 Dock 栏。' : '已隐藏底部 Dock 栏。');
        }
      } else if (action === 'notif-jump-permission') {
        if (!readAndroidBridgeInfo() || !window.GitpolarAndroid?.openNotificationSettings) {
          c.notify('请在 Gitpolar Android 客户端中打开「设置 → 通知设置」，点击即可直达手机系统通知设置。');
        } else {
          window.GitpolarAndroid.setBgPushEnabled?.(true);
          window.GitpolarAndroid.openNotificationSettings();
        }
      } else if (action === 'notif-jump-battery') {
        if (!readAndroidBridgeInfo() || (!window.GitpolarAndroid?.openBatterySettings && !window.GitpolarAndroid?.openKeepAliveSettings)) {
          c.notify('请在 Gitpolar Android 客户端中打开「设置 → 通知设置」，点击即可直达手机后台电源耗电管理。');
        } else if (typeof window.GitpolarAndroid.openBatterySettings === 'function') {
          window.GitpolarAndroid.openBatterySettings();
        } else {
          window.GitpolarAndroid.openKeepAliveSettings?.();
        }
      } else if (action === 'notif-toggle-feishu') {
        const nextEnabled = b.getAttribute('aria-checked') !== 'true';
        if (c.onServer && c.session?.user) {
          const data = await c.api('notifications/settings', {
            method: 'PUT',
            body: { feishuNotifyEnabled: nextEnabled },
          });
          notifSettingsCache.set(String(c.session.user.id || 'me'), { data });
        } else {
          notifSettingsCache.set('me', { data: { feishuNotifyEnabled: nextEnabled, feishuBound: true } });
        }
        c.rerender();
        c.notify(nextEnabled ? '已开启接收飞书通知（App 后台离线时自动补发）。' : '已关闭接收飞书通知。');
      } else if (action === 'app-check-update') {
        window.GitpolarAndroid?.checkUpdate?.();
      } else if (action === 'app-toggle-push') {
        const cur = b.getAttribute('aria-checked') ?? b.getAttribute('aria-pressed');
        const nextEnabled = cur !== 'true';
        window.GitpolarAndroid?.setBgPushEnabled?.(nextEnabled);
        c.rerender();
        c.notify(nextEnabled ? '已开启后台实时通知。' : '已关闭后台实时通知。');
      } else if (action === 'app-test-notify') {
        window.GitpolarAndroid?.sendTestNotification?.();
        c.notify('将在 3 秒后发送测试通知，可先锁屏查看提醒效果。');
      } else if (action === 'app-open-notify-settings') {
        window.GitpolarAndroid?.openNotificationSettings?.();
      } else if (action === 'app-open-keepalive') {
        window.GitpolarAndroid?.openKeepAliveSettings?.();
      } else if (action === 'copy-token') {
        const val = document.querySelector('#gh-new-token-value')?.value || lastCreatedToken || '';
        if (val) await copyDirectWithFeedback(val, b, c, '个人访问令牌已复制到剪贴板。');
      } else if (action === 'revoke-token') {
        await c.api('tokens/' + encodeURIComponent(b.dataset.tokenId), { method: 'DELETE' });
        tokenCache.clear();
        c.rerender();
        c.notify('访问令牌已撤销。');
      } else if (action === 'mcp-tab') {
        mcpConfigTab = b.dataset.tab || 'json';
        c.rerender();
      } else if (action === 'mcp-refresh') {
        mcpTokenCache.clear();
        c.rerender();
      } else if (action === 'copy-mcp-token') {
        const val = document.querySelector('#gh-new-mcp-token-value')?.value || lastCreatedMcpToken || '';
        if (val) await copyDirectWithFeedback(val, b, c, '个人 MCP 令牌已复制到剪贴板。');
      } else if (action === 'copy-mcp-endpoint') {
        const val = b.dataset.endpoint || `${location.origin}/mcp`;
        await copyDirectWithFeedback(val, b, c, 'MCP 端点地址已复制到剪贴板。');
      } else if (action === 'copy-mcp-snippet') {
        const val = document.querySelector('#gh-mcp-snippet')?.textContent || '';
        if (val) await copyDirectWithFeedback(val, b, c, '客户端 MCP 配置已复制到剪贴板。');
      } else if (action === 'mcp-preset-scopes') {
        const preset = b.dataset.preset || 'recommended';
        for (const box of document.querySelectorAll('#gh-mcp-token-form input[name="scopes"]')) {
          if (preset === 'all') box.checked = true;
          else if (preset === 'readonly') box.checked = box.dataset.readonly === '1';
          else box.checked = box.dataset.defaultOn === '1';
        }
      } else if (action === 'mcp-toggle-token') {
        const nextEnabled = b.dataset.enabled !== '1';
        await c.api('me/mcp-tokens/' + encodeURIComponent(b.dataset.tokenId), {
          method: 'PATCH',
          body: { enabled: nextEnabled },
        });
        mcpTokenCache.clear();
        c.rerender();
        c.notify(nextEnabled ? '个人 MCP 令牌已恢复启用。' : '个人 MCP 令牌已暂停。');
      } else if (action === 'mcp-toggle-serial-tx') {
        let curScopes = [];
        try { curScopes = JSON.parse(b.dataset.scopes || '[]'); } catch {}
        const hasTx = b.dataset.hasTx === '1';
        const nextScopes = hasTx
          ? curScopes.filter((s) => s !== 'serial:write')
          : [...new Set([...curScopes, 'serial:read', 'serial:write'])];
        await c.api('me/mcp-tokens/' + encodeURIComponent(b.dataset.tokenId), {
          method: 'PATCH',
          body: { scopes: nextScopes },
        });
        mcpTokenCache.clear();
        c.rerender();
        c.notify(hasTx ? '已关闭该令牌的串口发送权限（仅保留只读）。' : '已为该令牌开启串口发送权限。');
      } else if (action === 'mcp-revoke-token') {
        await c.api('me/mcp-tokens/' + encodeURIComponent(b.dataset.tokenId), { method: 'DELETE' });
        mcpTokenCache.clear();
        c.rerender();
        c.notify('个人 MCP 令牌已撤销。');
      }
    } catch (err) {
      c.notify(err.message);
    } finally {
      b.disabled = false;
    }
  });
  document.addEventListener('submit', async (e) => {
    if (e.target.id === 'gh-list-search') {
      e.preventDefault(); location.hash = e.target.dataset.href + '?' + new URLSearchParams({q:queryText(new FormData(e.target).get('q'), false)}); return;
    }
    if (e.target.classList?.contains('gh-aa-note-form') && current) {
      e.preventDefault();
      const form = e.target,
        c = current,
        button = form.querySelector('[type=submit]');
      button.disabled = true;
      try {
        const note = String(new FormData(form).get('note') ?? '');
        const data = await c.api('me/auto-approvals', {
          method: 'PUT',
          body: {
            approvalType: form.dataset.approvalType,
            scopeId: form.dataset.scopeId ?? '',
            note,
          },
        });
        autoApprovalCache.set(String(c.session?.user?.id || 'me'), { data });
        c.rerender();
        c.notify('自动审批备注已保存。');
      } catch (err) {
        c.notify(err.message);
      } finally {
        button.disabled = false;
      }
      return;
    }
    if (e.target.id === 'gh-mcp-token-form' && current) {
      e.preventDefault();
      const form = e.target,
        c = current,
        button = form.querySelector('[type=submit]');
      const fd = new FormData(form);
      const name = String(fd.get('name') ?? '').trim();
      const expiresInDays = String(fd.get('expiresInDays') ?? '').trim();
      const scopes = fd.getAll('scopes').map((v) => String(v).trim()).filter(Boolean);
      if (!name) return;
      if (!scopes.length) {
        c.notify('请至少勾选一项 MCP 权限范围。');
        return;
      }
      button.disabled = true;
      try {
        const data = await c.api('me/mcp-tokens', {
          method: 'POST',
          body: {
            name,
            scopes,
            ...(expiresInDays ? { expiresInDays: Number(expiresInDays) } : {}),
          },
        });
        lastCreatedMcpToken = data.plaintextToken || null;
        mcpTokenCache.clear();
        c.rerender();
        c.notify('个人 MCP 令牌已生成，请立即复制令牌或客户端配置。');
      } catch (err) {
        c.notify(err.message);
      } finally {
        button.disabled = false;
      }
      return;
    }
    if (e.target.id === 'gh-token-form' && current) {
      e.preventDefault();
      const form = e.target,
        c = current,
        button = form.querySelector('[type=submit]');
      const name = String(new FormData(form).get('name') ?? '').trim();
      if (!name) return;
      button.disabled = true;
      try {
        const data = await c.api('tokens', { method: 'POST', body: { name } });
        lastCreatedToken = data.token || null;
        tokenCache.clear();
        c.rerender();
        c.notify('个人访问令牌已生成，请立即复制保存。');
      } catch (err) {
        c.notify(err.message);
      } finally {
        button.disabled = false;
      }
      return;
    }
    if (!['gh-profile-form', 'gh-pins-form'].includes(e.target.id) || !current) return;
    e.preventDefault();
    const form = e.target,
      c = current,
      button = form.querySelector('[type=submit]');
    button.disabled = true;
    const data = new FormData(form);
    const input = form.id === 'gh-pins-form' ? { pins: data.getAll('repo') } : Object.fromEntries(data);
    const feedback = form.querySelector('[role=status]');
    try {
      await c.api('me/profile', { method: 'PATCH', body: input });
      profileCache.clear();
      if (form.id === 'gh-pins-form') form.closest('dialog').close();
      c.rerender();
      c.notify('个人资料已更新。');
    } catch (err) {
      if (feedback) feedback.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });
  document.addEventListener('input', (e) => {
    const id = e.target.id;
    if (id === 'gh-side-search' || id === 'gh-profile-repo-search') {
      const host = document.querySelector(id === 'gh-side-search' ? '#gh-side-repos' : '#gh-profile-repos'),
        q = e.target.value.toLowerCase();
      for (const [index, row] of Array.from(host?.children || []).entries()) row.hidden = q ? !row.textContent.toLowerCase().includes(q) : id === 'gh-side-search' && index >= 7;
    }
  });
  document.addEventListener('change', (e) => {
    if (e.target.id === 'gh-list-sort') {
      const parts = location.hash.split('?'); const q = new URLSearchParams(parts[1]);
      q.set('q', (q.get('q') || 'is:issue state:open').replace(/(?:^|\s)sort:\S+/g,'') + ' sort:' + e.target.value);
      location.hash = parts[0] + '?' + q;
    }
    if (e.target.id === 'gh-contribution-year') {
      const path = location.hash.split('?')[0];
      const query = new URLSearchParams(location.hash.split('?')[1]);
      if(e.target.value)query.set('year',e.target.value);else query.delete('year');
      location.hash = path + '?' + query;
    }
    if (e.target.id === 'gh-feed-filter' && current) {
      feed = e.target.value;
      current.rerender();
    }
  });
  document.addEventListener('change',async e=>{
    if(e.target.id!=='gh-avatar-upload' || !e.target.files.length)return;
    try {
      const pic=await createImageBitmap(e.target.files[0]),size=Math.min(pic.width,pic.height),canvas=document.createElement('canvas');
      canvas.width=canvas.height=160;
      canvas.getContext('2d').drawImage(pic,(pic.width-size)/2,(pic.height-size)/2,size,size,0,0,160,160);pic.close();
      await current.api('me/avatar',{method:'PUT',body:{png:canvas.toDataURL('image/png').split(',')[1]}});await current.refresh();
    } catch(error){current.notify(error.message);}
  });
  document.addEventListener('click',e=>{if(e.target.id==='gh-avatar-reset')current.api('me/avatar',{method:'DELETE'}).then(()=>current.refresh()).catch(err=>current.notify(err.message));});
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('gitpolar:android-resume', () => {
      if (current) current.rerender();
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && current && /^#\/settings(?:\/|$)/.test(location.hash || '')) {
      current.rerender();
    }
  });
  window.GitpolarGithub = {
    isGithub,
    dashboard,
    profilePage,
    settings,
    pullPage,
    issuePage,
    repositoryOverview,
    pullCount(c, repo) {
      if (!c.onServer || !canTeam(c)) return null;
      if(repo.kind!=='album')return (c.codePulls||[]).filter(p=>p.repo===repo.name && p.state==='open').length;
      current = c;
      const result = loadCached(c, repo.name, 'repos/' + repo.name + '/album/pulls', requestCache);
      return result.data?.pulls.filter((p) => p.state === 'open').length ?? null;
    },
    files,
    invalidate() {
      profileCache.clear();
      requestCache.clear();
      autoApprovalCache.clear();
      tokenCache.clear();
      mcpTokenCache.clear();
      notifSettingsCache.clear();
      lastCreatedToken = null;
      lastCreatedMcpToken = null;
    },
  };
})();
