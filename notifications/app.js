import {
  isDialogBackdropClick,
  markDialogOpened,
  shellIcon as icon,
  trackDialogBackdropPointer,
} from '/ui/navigation.js';

const rootEl = document.getElementById('notify-app');
const dialogEl = document.getElementById('nt-dialog');
const lightboxEl = document.getElementById('nt-lightbox');
trackDialogBackdropPointer(dialogEl);
trackDialogBackdropPointer(lightboxEl);
const toastEl = document.getElementById('nt-toast');

const CATEGORIES = [
  { id: 'all', label: '全部通知', icon: 'inbox' },
  { id: 'task', label: '任务通知', icon: 'tasklist' },
  { id: 'repo', label: '仓库变动', icon: 'repo' },
  { id: 'issue', label: 'Issue 通知', icon: 'issue-opened' },
  { id: 'procurement_approval', label: '采购审批', icon: 'shield-check' },
  { id: 'procurement_progress', label: '采购进度', icon: 'rocket' },
  { id: 'duty', label: '职务指派', icon: 'people' },
  { id: 'mention', label: '@与群聊', icon: 'bell' },
];

function categoryIconName(catId) {
  return CATEGORIES.find((c) => c.id === catId)?.icon || 'bell';
}

const state = {
  user: null,
  summary: null,
  users: [],
  usersLoaded: false,
  mode: 'system', // 'system' | 'dm' | 'group'
  mobileDetail: false,

  // System notifications
  category: 'all',
  unreadOnly: false,
  notifQuery: '',
  notifications: [],
  notifTotal: 0,
  notifHasMore: false,
  notifLoading: false,

  // Conversations & chat
  conversations: [],
  sidebarQuery: '',
  activeConvId: null,
  activeDetail: null, // { conversation, members, messages, hasMoreBefore }
  loadingConvId: null,
  convLoadSeq: 0,
  showMembersPanel: false,

  // Per-conversation composer drafts & solitaire input drafts
  drafts: new Map(), // convId -> { text, pendingFile, selectedMentionIds: Set, mentionAll: boolean }
  solitaireDrafts: new Map(), // solitaireId -> string

  // Active composer view state (synced with drafts.get(activeConvId))
  draftText: '',
  pendingFile: null, // { file, kind, previewUrl }
  selectedMentionIds: new Set(),
  mentionAll: false,
  mentionOpen: false,
  mentionQuery: '',
  mentionStartIndex: -1,
  mentionCursor: 0,
  sending: false,
};

function getDraft(convId) {
  if (!convId) return null;
  let d = state.drafts.get(convId);
  if (!d) {
    d = { text: '', pendingFile: null, selectedMentionIds: new Set(), mentionAll: false };
    state.drafts.set(convId, d);
  }
  return d;
}

function saveDraftForConv(convId) {
  if (!convId) return;
  const d = getDraft(convId);
  d.text = state.draftText;
  d.pendingFile = state.pendingFile;
  d.selectedMentionIds = new Set(state.selectedMentionIds);
  d.mentionAll = state.mentionAll;
}

function loadDraftForConv(convId) {
  const d = convId ? getDraft(convId) : null;
  state.draftText = d ? d.text : '';
  state.pendingFile = d ? d.pendingFile : null;
  state.selectedMentionIds = d ? new Set(d.selectedMentionIds) : new Set();
  state.mentionAll = d ? Boolean(d.mentionAll) : false;
  state.mentionOpen = false;
  state.mentionQuery = '';
  state.mentionStartIndex = -1;
}

let sse = null;
let sseReconnectTimer = null;
let toastTimer = null;
let searchDebounce = null;
let sseRefreshTimer = null;

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
}

function showToast(message) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3200);
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const diff = Date.now() - date.getTime();
  if (diff < 45_000) return '刚刚';
  if (diff < 3600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`;
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  const M = date.getMonth() + 1;
  const D = date.getDate();
  if (sameYear) return `${M}/${D} ${hh}:${mm}`;
  return `${date.getFullYear()}/${M}/${D}`;
}

function formatFullTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function colorClassForSeed(seed) {
  let hash = 0;
  const s = String(seed || 'u');
  for (const ch of s) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `c${hash % 8}`;
}

function renderAvatar({ userId, name, avatarVersion, isGroup = false, size = '' }) {
  const cls = `nt-avatar${isGroup ? ' group' : ''}${size ? ' ' + size : ''}`;
  if (!isGroup && userId && avatarVersion) {
    return `<span class="${cls}"><img alt="" src="/api/notifications/users/${encodeURIComponent(userId)}/avatar?v=${encodeURIComponent(avatarVersion)}"></span>`;
  }
  const label = Array.from(String(name || '?').trim()).slice(0, isGroup ? 2 : 1).join('').toUpperCase() || '?';
  const colorCls = isGroup ? '' : ` ${colorClassForSeed(name || userId)}`;
  return `<span class="${cls}${colorCls}" aria-hidden="true">${esc(label)}</span>`;
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body && !(body instanceof FormData) && typeof body === 'object') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch('/api/notifications' + path, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    location.assign('/login/?returnTo=' + encodeURIComponent(location.pathname + location.hash));
    throw new Error('请先登录。');
  }
  if (!res.ok) {
    throw new Error(data.error || `请求失败（${res.status}）`);
  }
  return data;
}

function broadcastSummary(summary) {
  if (!summary) return;
  state.summary = summary;
  if (summary.user) state.user = summary.user;
  window.dispatchEvent(new CustomEvent('gitpolar:notifications-summary', { detail: summary }));
  const dotList = document.querySelectorAll('.notification-dot');
  for (const dot of dotList) {
    dot.hidden = !(summary.totalUnread > 0);
  }
}

async function loadSummary() {
  const data = await api('/summary');
  broadcastSummary(data);
  return data;
}

async function ensureUsersLoaded() {
  if (state.usersLoaded) return state.users;
  const data = await api('/users');
  state.users = data.users || [];
  state.usersLoaded = true;
  return state.users;
}

async function loadNotifications(append = false) {
  state.notifLoading = true;
  if (!append) renderWorkspace();
  try {
    const qs = new URLSearchParams({
      category: state.category,
      limit: '50',
      offset: append ? String(state.notifications.length) : '0',
    });
    if (state.unreadOnly) qs.set('unread', '1');
    if (state.notifQuery.trim()) qs.set('q', state.notifQuery.trim());
    const data = await api('/list?' + qs.toString());
    broadcastSummary(data.summary);
    state.notifications = append ? [...state.notifications, ...data.items] : data.items;
    state.notifTotal = data.total;
    state.notifHasMore = Boolean(data.hasMore);
  } catch (err) {
    showToast(err.message);
  } finally {
    state.notifLoading = false;
    renderAll();
  }
}

async function loadConversations() {
  const data = await api('/conversations?kind=all');
  state.conversations = data.conversations || [];
  if (state.summary && data.quota) {
    state.summary.quota = data.quota;
  }
  return state.conversations;
}

async function openConversation(convId, { scrollBottom = true, markRead = true } = {}) {
  const prevRenderedId = state.activeDetail?.conversation?.id || null;
  const isSwitching = prevRenderedId !== convId;
  if (isSwitching && prevRenderedId) {
    saveDraftForConv(prevRenderedId);
  }
  const seq = ++state.convLoadSeq;
  state.activeConvId = convId;
  state.mobileDetail = true;
  if (isSwitching) {
    state.loadingConvId = convId;
    state.activeDetail = null;
    loadDraftForConv(convId);
    renderWorkspace();
  }
  try {
    const data = await api(`/conversations/${encodeURIComponent(convId)}?limit=80`);
    if (seq !== state.convLoadSeq) return;
    state.loadingConvId = null;
    state.activeConvId = convId;
    state.activeDetail = data;
    state.mode = data.conversation.kind === 'group' ? 'group' : 'dm';
    const lastLoadedId = data.messages.length ? data.messages[data.messages.length - 1].id : data.conversation.lastMessageId;
    if (markRead && lastLoadedId > 0) {
      const readRes = await api(`/conversations/${encodeURIComponent(convId)}/read`, {
        method: 'POST',
        body: { lastMessageId: lastLoadedId },
      });
      if (seq !== state.convLoadSeq) return;
      broadcastSummary(readRes.summary);
      data.conversation.unreadCount = 0;
      data.conversation.hasUnreadMention = false;
      const idx = state.conversations.findIndex((c) => c.id === convId);
      if (idx >= 0) {
        state.conversations[idx].unreadCount = 0;
        state.conversations[idx].hasUnreadMention = false;
      }
    }
    const targetHash = `#chat/${encodeURIComponent(convId)}`;
    if (location.hash !== targetHash) {
      history.replaceState(null, '', targetHash);
    }
    renderAll();
    if (scrollBottom) scrollMessagesToBottom();
  } catch (err) {
    if (seq !== state.convLoadSeq) return;
    state.loadingConvId = null;
    showToast(err.message);
    state.activeConvId = null;
    state.activeDetail = null;
    loadDraftForConv(null);
    await loadConversations().catch(() => {});
    renderAll();
  }
}

async function openDmWithUser(targetUserId) {
  try {
    const res = await api('/dm', { method: 'POST', body: { targetUserId: Number(targetUserId) } });
    await loadConversations();
    state.mode = 'dm';
    await openConversation(res.conversation.id);
  } catch (err) {
    showToast(err.message);
  }
}

async function loadOlderMessages() {
  if (!state.activeDetail || !state.activeDetail.messages.length) return;
  const firstId = state.activeDetail.messages[0].id;
  const scroller = rootEl.querySelector('.nt-messages');
  const prevHeight = scroller ? scroller.scrollHeight : 0;
  try {
    const data = await api(`/conversations/${encodeURIComponent(state.activeConvId)}?beforeId=${firstId}&limit=60`);
    state.activeDetail.messages = [...data.messages, ...state.activeDetail.messages];
    state.activeDetail.hasMoreBefore = data.hasMoreBefore;
    renderWorkspace();
    const nextScroller = rootEl.querySelector('.nt-messages');
    if (nextScroller) {
      nextScroller.scrollTop = nextScroller.scrollHeight - prevHeight;
    }
  } catch (err) {
    showToast(err.message);
  }
}

function scrollMessagesToBottom() {
  requestAnimationFrame(() => {
    const scroller = rootEl.querySelector('.nt-messages');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
}

// ---------------------------------------------------------------------------
// Message text rendering (safe links + @mention highlights)
// ---------------------------------------------------------------------------
function renderFormattedBody(text, mentions) {
  const raw = String(text || '');
  if (!raw) return '';
  const myId = state.user?.id;
  const mentionedNames = new Set();
  if (mentions?.all) {
    mentionedNames.add('@所有人');
    mentionedNames.add('@全体成员');
    mentionedNames.add('@all');
  }
  for (const u of mentions?.users || []) {
    if (u.name) mentionedNames.add('@' + u.name);
    if (u.username) mentionedNames.add('@' + u.username);
  }

  // Split by URLs or @tokens safely
  const tokenRegex = /(https?:\/\/[^\s<>'"]+|@[^\s@()\[\]（）【】，。；：、!！?？]{1,48})/gi;
  let out = '';
  let lastIndex = 0;
  for (const match of raw.matchAll(tokenRegex)) {
    const idx = match.index;
    if (idx > lastIndex) out += esc(raw.slice(lastIndex, idx));
    const part = match[0];
    if (/^https?:\/\//i.test(part)) {
      out += `<a href="${esc(part)}" target="_blank" rel="noopener noreferrer">${esc(part)}</a>`;
    } else if (part.startsWith('@')) {
      const lower = part.toLowerCase();
      const isAll = mentions?.all && ['@所有人', '@全体成员', '@all'].includes(lower);
      const matchedUser = (mentions?.users || []).find(
        (u) => ('@' + (u.name || '')).toLowerCase() === lower || ('@' + (u.username || '')).toLowerCase() === lower
      );
      if (isAll || matchedUser) {
        const isMe = isAll || (matchedUser && Number(matchedUser.id) === myId);
        out += `<span class="nt-mention-chip${isMe ? ' is-me' : ''}">${esc(part)}</span>`;
      } else {
        out += esc(part);
      }
    } else {
      out += esc(part);
    }
    lastIndex = idx + part.length;
  }
  if (lastIndex < raw.length) out += esc(raw.slice(lastIndex));
  return out;
}

// ---------------------------------------------------------------------------
// Rendering: GitHub Page Header + UnderlineNav + Left ActionList Rail
// ---------------------------------------------------------------------------
function renderCounter(n, emphasize = false) {
  if (!(n > 0)) return '';
  return `<span class="nt-counter${emphasize ? ' is-unread' : ''}">${n > 99 ? '99+' : n}</span>`;
}

function renderPageHeader() {
  const s = state.summary || { systemUnread: 0, dmUnread: 0, groupUnread: 0, quota: {} };
  const quota = s.quota || { ownedCount: 0, limit: 3, unlimited: false, canCreate: true, roleTag: '组员' };
  const quotaBadge = quota.unlimited
    ? `${quota.roleTag} · 无限制建群（已建 ${quota.ownedCount} 个）`
    : `${quota.roleTag} · 已建 ${quota.ownedCount} / ${quota.limit} 个群`;

  return `
    <header class="nt-page-head">
      <div class="nt-page-title-wrap">
        <h1>${icon('inbox')}通知</h1>
        <span class="nt-page-quota">${esc(quotaBadge)}</span>
      </div>
      <div class="nt-page-actions">
        <button type="button" class="nt-btn" data-action="open-new-dm">${icon('comment')}发起私信</button>
        <button type="button" class="nt-btn primary" data-action="open-create-group"${quota.canCreate ? '' : ' disabled title="普通组员最多创建 3 个群聊"'}>${icon('plus')}新建群聊</button>
      </div>
    </header>
    <nav class="nt-mode-tabs" role="tablist" aria-label="通知与会话分区">
      <button type="button" role="tab" class="nt-mode-tab" data-switch-mode="system" data-kind="system" aria-selected="${state.mode === 'system'}">
        ${icon('inbox')}通知${renderCounter(s.systemUnread || 0, true)}
      </button>
      <button type="button" role="tab" class="nt-mode-tab" data-switch-mode="dm" data-kind="dm" aria-selected="${state.mode === 'dm'}">
        ${icon('comment')}私信${renderCounter(s.dmUnread || 0, true)}
      </button>
      <button type="button" role="tab" class="nt-mode-tab" data-switch-mode="group" data-kind="group" aria-selected="${state.mode === 'group'}">
        ${icon('people')}群聊${renderCounter(s.groupUnread || 0, true)}
      </button>
    </nav>
  `;
}

function renderSidebar() {
  const s = state.summary || { systemUnread: 0, dmUnread: 0, groupUnread: 0, byCategory: {}, quota: {} };
  const quota = s.quota || { ownedCount: 0, limit: 3, unlimited: false, canCreate: true, roleTag: '组员' };

  if (state.mode === 'system') {
    const allCat = CATEGORIES[0];
    const subCats = CATEGORIES.slice(1);
    const renderCatBtn = (cat) => {
      const unread = cat.id === 'all' ? (s.systemUnread || 0) : (s.byCategory?.[cat.id] || 0);
      const active = state.category === cat.id;
      return `
        <button type="button" class="nt-cat-item" data-select-category="${esc(cat.id)}" data-kind="${esc(cat.id)}"${active ? ' aria-current="page"' : ''}>
          <span class="nt-cat-left">
            <span class="nt-cat-icon ${esc(cat.id)}">${icon(cat.icon)}</span>
            <span>${esc(cat.label)}</span>
          </span>
          ${renderCounter(unread, unread > 0)}
        </button>
      `;
    };
    return `
      <aside class="nt-rail" aria-label="通知分类筛选">
        <nav class="nt-cat-nav" aria-label="按类型筛选">
          ${renderCatBtn(allCat)}
          <div class="nt-rail-divider" role="separator"></div>
          <div class="nt-section-label">按类型筛选</div>
          ${subCats.map(renderCatBtn).join('')}
        </nav>
      </aside>
    `;
  }

  if (state.mode === 'dm') {
    const q = state.sidebarQuery.trim().toLowerCase();
    const dms = state.conversations.filter((c) => c.kind === 'dm' && (!q || c.title.toLowerCase().includes(q) || (c.peer?.username || '').toLowerCase().includes(q)));
    const dmItems = dms.map((c) => {
      const dmReadFlag = c.lastMessageBySelf && c.peerLastReadMessageId !== null
        ? (c.lastMessageReadByPeer
          ? '<span class="nt-dm-flag is-read">[已读]</span>'
          : '<span class="nt-dm-flag is-unread">[未读]</span>')
        : '';
      return `
      <button type="button" class="nt-conv-item${state.activeConvId === c.id ? ' is-active' : ''}" data-open-conv="${esc(c.id)}" data-kind="conv:${esc(c.id)}"${state.activeConvId === c.id ? ' aria-current="page"' : ''}>
        ${renderAvatar({ userId: c.peer?.id, name: c.title, avatarVersion: c.peer?.avatarVersion })}
        <span class="nt-conv-meta">
          <span class="nt-conv-top">
            <span class="nt-conv-name">${esc(c.title)}</span>
            <span class="nt-conv-time">${esc(formatTime(c.lastMessageAt))}</span>
          </span>
          <span class="nt-conv-bottom">
            <span class="nt-conv-preview">${dmReadFlag}${esc(c.lastMessagePreview || '点击开始私信对话')}</span>
            ${renderCounter(c.unreadCount, true)}
          </span>
        </span>
      </button>
    `;
    }).join('');

    const dmPeerIds = new Set(dms.map((c) => c.peer?.id));
    const contacts = state.users
      .filter((u) => u.id !== state.user?.id && !dmPeerIds.has(u.id))
      .filter((u) => !q || u.name.toLowerCase().includes(q) || u.username.toLowerCase().includes(q) || u.roleLabel.includes(q))
      .slice(0, q ? 30 : 12);

    const contactHtml = contacts.length
      ? `<div class="nt-rail-divider" role="separator"></div><div class="nt-section-label">所有成员</div>` + contacts.map((u) => `
          <button type="button" class="nt-conv-item" data-start-dm="${u.id}">
            ${renderAvatar({ userId: u.id, name: u.name, avatarVersion: u.avatarVersion })}
            <span class="nt-conv-meta">
              <span class="nt-conv-top">
                <span class="nt-conv-name">${esc(u.name)} <span class="nt-pill">${esc(u.roleLabel)}</span></span>
              </span>
              <span class="nt-conv-preview">@${esc(u.username)}</span>
            </span>
          </button>
        `).join('')
      : '';

    return `
      <aside class="nt-rail is-chat-rail" aria-label="私信联系人列表">
        <div class="nt-rail-search">
          ${icon('search')}
          <input type="search" data-sidebar-search placeholder="搜索联系人或私信…" value="${esc(state.sidebarQuery)}">
        </div>
        <div class="nt-rail-list">
          ${dmItems || (q ? '' : '<div class="nt-section-label">暂无私信记录，选择下方成员发起私聊</div>')}
          ${contactHtml}
        </div>
      </aside>
    `;
  }

  const q = state.sidebarQuery.trim().toLowerCase();
  const groups = state.conversations.filter((c) => c.kind === 'group' && (!q || c.title.toLowerCase().includes(q)));
  const quotaText = quota.unlimited
    ? `<strong>${esc(quota.roleTag)}</strong> · 无限制建群（已建 ${quota.ownedCount} 个）`
    : `<strong>${esc(quota.roleTag)}</strong> · 已建 <strong>${quota.ownedCount} / ${quota.limit}</strong> 个群`;

  const groupItems = groups.map((c) => `
    <button type="button" class="nt-conv-item${state.activeConvId === c.id ? ' is-active' : ''}" data-open-conv="${esc(c.id)}" data-kind="conv:${esc(c.id)}"${state.activeConvId === c.id ? ' aria-current="page"' : ''}>
      ${renderAvatar({ name: c.title, isGroup: true })}
      <span class="nt-conv-meta">
        <span class="nt-conv-top">
          <span class="nt-conv-name">${esc(c.title)}${c.isOwner ? '<span class="nt-pill owner">群主</span>' : ''}</span>
          <span class="nt-conv-time">${esc(formatTime(c.lastMessageAt))}</span>
        </span>
        <span class="nt-conv-bottom">
          <span class="nt-conv-preview">${c.hasUnreadMention ? '<span class="nt-mention-flag">[有人@我]</span>' : ''}${esc(c.lastMessagePreview || `${c.memberCount} 位成员`)}</span>
          ${renderCounter(c.unreadCount, true)}
        </span>
      </span>
    </button>
  `).join('');

  return `
    <aside class="nt-rail is-chat-rail" aria-label="群聊列表">
      <div class="nt-rail-search">
        ${icon('search')}
        <input type="search" data-sidebar-search placeholder="搜索群聊名称…" value="${esc(state.sidebarQuery)}">
      </div>
      <div class="nt-quota-bar">
        <span>${quotaText}</span>
        <button type="button" class="nt-btn primary compact" data-action="open-create-group"${quota.canCreate ? '' : ' disabled title="普通组员最多创建 3 个群聊"'}>${icon('plus')}建群</button>
      </div>
      <div class="nt-rail-list">
        ${groupItems || '<div class="nt-section-label">暂无群聊，点击「建群」创建一个群聊</div>'}
      </div>
    </aside>
  `;
}

// ---------------------------------------------------------------------------
// Rendering: System Notification Feed (GitHub Notifications .Box pattern)
// ---------------------------------------------------------------------------
function renderSystemWorkspace() {
  const catObj = CATEGORIES.find((c) => c.id === state.category) || CATEGORIES[0];
  const unreadInCat = state.category === 'all'
    ? (state.summary?.systemUnread || 0)
    : (state.summary?.byCategory?.[state.category] || 0);

  const rows = state.notifications.map((n) => `
    <article class="nt-notif-row${n.isRead ? '' : ' is-unread'}" data-notif-id="${n.id}">
      <div class="nt-notif-icon-col">
        <span class="nt-cat-icon ${esc(n.category)}">${icon(categoryIconName(n.category))}</span>
      </div>
      <div class="nt-notif-body">
        <div class="nt-notif-title-line">
          ${n.isRead ? '' : '<span class="nt-unread-dot" aria-label="未读"></span>'}
          ${n.linkUrl
            ? `<a class="nt-notif-title" href="${esc(n.linkUrl)}" data-open-notif="${n.id}" data-link="${esc(n.linkUrl)}">${esc(n.title)}</a>`
            : `<span class="nt-notif-title">${esc(n.title)}</span>`}
          <span class="nt-pill ${esc(n.category)}">${esc(n.categoryLabel)}</span>
        </div>
        ${n.body ? `<p class="nt-notif-detail">${esc(n.body)}</p>` : ''}
        <div class="nt-notif-meta">
          <span class="nt-notif-actor">
            ${renderAvatar({ userId: n.actorId, name: n.actorName, avatarVersion: n.actorAvatarVersion, size: 'xs' })}
            <span>${esc(n.actorName)}</span>
          </span>
        </div>
      </div>
      <div class="nt-notif-right">
        <time class="nt-notif-time" title="${esc(formatFullTime(n.createdAt))}">${esc(formatTime(n.createdAt))}</time>
        <button type="button" class="nt-btn compact ghost" data-toggle-read="${n.id}" data-next-action="${n.isRead ? 'unread' : 'read'}" title="${n.isRead ? '标为未读' : '标为已读'}">
          ${icon(n.isRead ? 'dot-fill' : 'check')}
          <span>${n.isRead ? '标为未读' : '标为已读'}</span>
        </button>
      </div>
    </article>
  `).join('');

  return `
    <header class="nt-box-head">
      <div class="nt-box-head-left">
        <button type="button" class="nt-btn compact nt-mobile-back" data-mobile-back>${icon('arrow-left')}返回</button>
        <div class="nt-segmented" role="group" aria-label="已读筛选">
          <button type="button" class="nt-seg-btn${!state.unreadOnly ? ' is-active' : ''}" data-notif-filter="all">全部 (${state.notifTotal})</button>
          <button type="button" class="nt-seg-btn${state.unreadOnly ? ' is-active' : ''}" data-notif-filter="unread">未读 (${unreadInCat})</button>
        </div>
        <div class="nt-box-search">
          ${icon('search')}
          <input type="search" data-notif-search placeholder="筛选 ${esc(catObj.label)}…" value="${esc(state.notifQuery)}">
        </div>
      </div>
      <div class="nt-box-head-right">
        ${unreadInCat > 0 ? `<button type="button" class="nt-btn compact" data-action="read-category">${icon('check')}${state.category === 'all' ? '全部已读' : '本类已读'}</button>` : ''}
        <button type="button" class="nt-btn compact" data-action="refresh-notifications" title="刷新通知">${icon('sync')}刷新</button>
      </div>
    </header>
    <div class="nt-notif-list">
      ${state.notifLoading && !state.notifications.length
        ? '<p class="nt-loading">正在加载通知…</p>'
        : (rows || `<div class="nt-empty"><span class="nt-empty-icon">${icon(catObj.icon)}</span><h3>暂无${state.unreadOnly ? '未读' : ''}${esc(catObj.label)}</h3><p>任务下发、仓库变动、Issue、采购审批与进度更新、职务指派和群聊 @ 提及都会实时汇总在这里。</p></div>`)}
    </div>
    ${state.notifHasMore ? '<div class="nt-notif-foot"><button type="button" class="nt-btn compact" data-action="load-more-notifs">加载更多通知</button></div>' : ''}
  `;
}

// ---------------------------------------------------------------------------
// Rendering: Solitaire Card (GitHub .Box Widget)
// ---------------------------------------------------------------------------
function renderSolitaireCard(sol, conv) {
  if (!sol) return '';
  const myId = state.user?.id;
  const canManage = sol.creatorId === myId || conv.isOwner;
  const isOpen = sol.status === 'open';

  const entriesHtml = sol.entries.length
    ? sol.entries.map((entry) => {
        const canEdit = isOpen && (entry.userId === myId || conv.isOwner);
        const canDelete = entry.userId === myId || conv.isOwner || sol.creatorId === myId;
        return `
          <li class="nt-sol-entry">
            <span class="nt-sol-num">${entry.ordinal}.</span>
            <span class="nt-sol-entry-text">
              ${esc(entry.content)}
              <span class="nt-sol-entry-author">${esc(entry.userName)}</span>
            </span>
            <span class="nt-sol-entry-ops">
              ${canEdit ? `<button type="button" class="nt-btn compact ghost icon-only" data-sol-edit="${esc(sol.id)}" data-entry-id="${entry.id}" data-entry-text="${esc(entry.content)}" title="修改条目" aria-label="修改条目">${icon('pencil')}</button>` : ''}
              ${canDelete ? `<button type="button" class="nt-btn compact ghost icon-only" data-sol-delete="${esc(sol.id)}" data-entry-id="${entry.id}" title="删除条目" aria-label="删除条目">${icon('x')}</button>` : ''}
            </span>
          </li>
        `;
      }).join('')
    : '<li class="nt-sol-entry"><span class="nt-sol-num">-</span><span class="nt-sol-entry-text nt-muted-text">暂无接龙记录，快来填写第一条吧</span><span></span></li>';

  const placeholder = sol.example
    ? `示例：${sol.example}`
    : `输入接龙内容（如：${state.user?.name || '姓名'} + 备注）`;

  return `
    <div class="nt-solitaire" data-solitaire-id="${esc(sol.id)}">
      <div class="nt-sol-head">
        <div class="nt-sol-title">
          ${icon('tasklist')}
          <span>${esc(sol.title)}</span>
        </div>
        <span class="nt-pill ${isOpen ? 'state-open' : 'state-closed'}">${isOpen ? '进行中' : '已截止'}</span>
      </div>
      ${sol.description ? `<div class="nt-sol-desc">${esc(sol.description)}</div>` : ''}
      <ol class="nt-sol-entries">${entriesHtml}</ol>
      ${isOpen ? `
        <form class="nt-sol-form" data-sol-join-form="${esc(sol.id)}">
          <input type="text" name="content" maxlength="240" value="${esc(state.solitaireDrafts.get(sol.id) || '')}" placeholder="${esc(placeholder)}" required>
          <button type="submit" class="nt-btn primary compact">参与接龙</button>
        </form>
      ` : ''}
      <div class="nt-sol-foot">
        <span>发起人：${esc(sol.creatorName)} · ${sol.participantCount} 人参与 / ${sol.entryCount} 条</span>
        <div class="nt-row-gap-6">
          <button type="button" class="nt-btn compact" data-sol-copy="${esc(sol.id)}">${icon('copy')}复制</button>
          ${canManage ? `<button type="button" class="nt-btn compact" data-sol-toggle="${esc(sol.id)}" data-next-status="${isOpen ? 'closed' : 'open'}">${isOpen ? '截止接龙' : '重新开放'}</button>` : ''}
        </div>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Rendering: Chat Workspace (DM / Group)
// ---------------------------------------------------------------------------
function getMentionCandidates() {
  if (!state.activeDetail || state.activeDetail.conversation.kind !== 'group') return [];
  const q = state.mentionQuery.toLowerCase();
  const list = [];
  if (!q || '所有人'.includes(q) || 'all'.includes(q) || '全体'.includes(q)) {
    list.push({ all: true, id: 'all', name: '所有人', username: 'all', roleLabel: '全群提醒' });
  }
  for (const m of state.activeDetail.members) {
    if (m.id === state.user?.id) continue;
    if (!q || m.name.toLowerCase().includes(q) || m.username.toLowerCase().includes(q)) {
      list.push({ all: false, ...m });
    }
  }
  return list.slice(0, 12);
}

function renderMentionPopover() {
  if (!state.mentionOpen) return '';
  const candidates = getMentionCandidates();
  if (!candidates.length) return '';
  const cursor = Math.min(state.mentionCursor, candidates.length - 1);
  return `
    <div class="nt-mention-pop" role="listbox" aria-label="选择要 @ 的成员">
      ${candidates.map((c, idx) => `
        <button type="button" class="nt-mention-opt${idx === cursor ? ' is-selected' : ''}" data-pick-mention="${esc(c.all ? 'all' : String(c.id))}">
          ${c.all ? '<span class="nt-avatar xs group">@</span>' : renderAvatar({ userId: c.id, name: c.name, avatarVersion: c.avatarVersion, size: 'xs' })}
          <span>${esc(c.all ? '所有人' : c.name)}</span>
          <small>${esc(c.all ? '提醒全体群成员' : '@' + c.username)}</small>
        </button>
      `).join('')}
    </div>
  `;
}

function renderChatWorkspace() {
  if (!state.activeDetail) {
    if (state.loadingConvId) {
      return '<div class="nt-empty"><p>正在加载会话…</p></div>';
    }
    const isGroup = state.mode === 'group';
    return `
      <div class="nt-empty">
        <span class="nt-empty-icon">${icon(isGroup ? 'people' : 'comment')}</span>
        <h3>${isGroup ? '选择一个群聊或新建群聊' : '选择一个联系人开始私信'}</h3>
        <p>${isGroup
          ? '群聊支持发图片、发文件、@提醒成员和群内接龙。群主可以拉人、踢人和管理群信息。'
          : '任何已登录成员都可以向站内任意成员发送私信，支持文字、图片和文件。'}</p>
        <div class="nt-empty-actions">
          ${isGroup
            ? `<button type="button" class="nt-btn primary" data-action="open-create-group">${icon('plus')}新建群聊</button>`
            : `<button type="button" class="nt-btn primary" data-action="open-new-dm">${icon('comment')}发起新私信</button>`}
        </div>
      </div>
    `;
  }

  const { conversation: conv, members, messages, hasMoreBefore } = state.activeDetail;
  const isGroup = conv.kind === 'group';
  const myId = state.user?.id;
  const ownerMember = members.find((m) => m.isOwner);

  const messageItems = messages.map((m) => {
    if (m.kind === 'system') {
      return `<div class="nt-msg-sys">${esc(m.body)} · <span title="${esc(formatFullTime(m.createdAt))}">${esc(formatTime(m.createdAt))}</span></div>`;
    }
    const isSelf = m.senderId === myId;
    let contentHtml = '';
    if (m.kind === 'solitaire' && m.solitaire) {
      contentHtml = renderSolitaireCard(m.solitaire, conv);
    } else if (m.kind === 'image' && m.attachment) {
      contentHtml = `
        <div class="nt-img-wrap">
          <img class="nt-img-thumb" src="${esc(m.attachment.inlineUrl)}" alt="${esc(m.attachment.originalName)}" loading="lazy" data-preview-img="${esc(m.attachment.inlineUrl)}" data-preview-download="${esc(m.attachment.url)}" data-preview-name="${esc(m.attachment.originalName)}">
          ${m.body ? `<div class="nt-bubble">${renderFormattedBody(m.body, m.mentions)}</div>` : ''}
        </div>
      `;
    } else if (m.kind === 'file' && m.attachment) {
      const ext = (m.attachment.originalName.split('.').pop() || 'FILE').slice(0, 5).toUpperCase();
      contentHtml = `
        <div class="nt-img-wrap">
          <div class="nt-file-card">
            <div class="nt-file-icon">${esc(ext)}</div>
            <div class="nt-file-meta">
              <div class="nt-file-name" title="${esc(m.attachment.originalName)}">${esc(m.attachment.originalName)}</div>
              <div class="nt-file-size">${esc(formatBytes(m.attachment.sizeBytes))}</div>
            </div>
            <a class="nt-btn compact" href="${esc(m.attachment.url)}" download="${esc(m.attachment.originalName)}">${icon('download')}下载</a>
          </div>
          ${m.body ? `<div class="nt-bubble">${renderFormattedBody(m.body, m.mentions)}</div>` : ''}
        </div>
      `;
    } else {
      contentHtml = `<div class="nt-bubble">${renderFormattedBody(m.body, m.mentions)}</div>`;
    }

    const isSenderOwner = isGroup && m.senderId === conv.ownerId;
    const showDmReceipt = isSelf && !isGroup && conv.peerLastReadMessageId !== null && conv.peerLastReadMessageId !== undefined;
    const isReadByPeer = showDmReceipt && (m.readByPeer === true || Number(conv.peerLastReadMessageId || 0) >= Number(m.id));
    const receiptHtml = showDmReceipt
      ? `<div class="nt-msg-receipt ${isReadByPeer ? 'is-read' : 'is-unread'}" data-read-state="${isReadByPeer ? 'read' : 'unread'}" title="${isReadByPeer ? '对方已读' : '对方未读'}">${icon(isReadByPeer ? 'check-circle' : 'circle')}<span>${isReadByPeer ? '已读' : '未读'}</span></div>`
      : '';
    return `
      <div class="nt-msg${isSelf ? ' is-self' : ''}" data-msg-id="${m.id}">
        ${renderAvatar({ userId: m.senderId, name: m.senderName, avatarVersion: m.senderAvatarVersion, size: 'sm' })}
        <div class="nt-msg-content">
          <div class="nt-msg-head">
            <span class="nt-msg-sender">${esc(m.senderName)}</span>
            ${isSenderOwner ? '<span class="nt-pill owner">群主</span>' : ''}
            <time title="${esc(formatFullTime(m.createdAt))}">${esc(formatTime(m.createdAt))}</time>
          </div>
          ${contentHtml}
          ${receiptHtml}
        </div>
      </div>
    `;
  }).join('');

  const membersPanelHtml = isGroup && state.showMembersPanel ? `
    <aside class="nt-members-panel" aria-label="群成员列表">
      <div class="nt-members-head">
        <h3>群成员（${members.length}）</h3>
        <button type="button" class="nt-btn compact ghost icon-only" data-action="toggle-members" aria-label="关闭成员栏">${icon('x')}</button>
      </div>
      <div class="nt-members-list">
        ${members.map((m) => `
          <div class="nt-member-row">
            ${renderAvatar({ userId: m.id, name: m.name, avatarVersion: m.avatarVersion, size: 'sm' })}
            <div class="nt-member-info">
              <div class="nt-member-name">
                <span>${esc(m.name)}</span>
                ${m.isOwner ? '<span class="nt-pill owner">群主</span>' : ''}
              </div>
              <div class="nt-member-sub">@${esc(m.username)} · ${esc(m.roleLabel)}</div>
            </div>
            ${conv.isOwner && !m.isOwner
              ? `<button type="button" class="nt-btn compact danger" data-kick-member="${m.id}" data-kick-name="${esc(m.name)}">踢出</button>`
              : ''}
          </div>
        `).join('')}
      </div>
      <div class="nt-members-foot">
        ${conv.isOwner ? `
          <button type="button" class="nt-btn primary" data-action="open-invite-members">${icon('plus')}拉人入群</button>
          <button type="button" class="nt-btn" data-action="open-edit-group">${icon('pencil')}编辑群名称与公告</button>
          <button type="button" class="nt-btn danger" data-action="dissolve-group">解散群聊</button>
        ` : `
          <button type="button" class="nt-btn danger" data-action="leave-group">${icon('sign-out')}退出群聊</button>
        `}
      </div>
    </aside>
  ` : '';

  const pendingHtml = state.pendingFile ? `
    <div class="nt-pending-file">
      ${state.pendingFile.previewUrl ? `<img src="${esc(state.pendingFile.previewUrl)}" alt="">` : '<div class="nt-file-icon">FILE</div>'}
      <div class="nt-flex-1-min">
        <div class="nt-file-name">${esc(state.pendingFile.file.name)}</div>
        <div class="nt-file-size">${state.pendingFile.kind === 'image' ? '图片' : '文件'} · ${esc(formatBytes(state.pendingFile.file.size))}</div>
      </div>
      <button type="button" class="nt-btn compact ghost icon-only" data-action="clear-pending-file" aria-label="取消附件">${icon('x')}</button>
    </div>
  ` : '';

  return `
    <header class="nt-box-head">
      <div class="nt-box-head-left">
        <button type="button" class="nt-btn compact nt-mobile-back" data-mobile-back>${icon('arrow-left')}返回</button>
        ${isGroup
          ? renderAvatar({ name: conv.title, isGroup: true, size: 'sm' })
          : renderAvatar({ userId: conv.peer?.id, name: conv.title, avatarVersion: conv.peer?.avatarVersion, size: 'sm' })}
        <div class="nt-min-0">
          <h2 class="nt-ws-title">${esc(conv.title)}${conv.isOwner ? ' <span class="nt-pill owner">群主</span>' : ''}</h2>
          <div class="nt-ws-sub">${isGroup
            ? `${members.length} 位成员 · 群主：${esc(ownerMember?.name || '未知')}`
            : `@${esc(conv.peer?.username || '')} · ${esc(conv.peer?.roleLabel || '成员')}`}</div>
        </div>
      </div>
      <div class="nt-box-head-right">
        ${isGroup && conv.isOwner ? `<button type="button" class="nt-btn primary compact" data-action="open-invite-members">${icon('plus')}拉人</button>` : ''}
        ${isGroup ? `<button type="button" class="nt-btn compact" data-action="toggle-members">${icon('people')}群成员 (${members.length})</button>` : ''}
      </div>
    </header>
    <div class="nt-chat-body-wrap">
      <div class="nt-chat-column">
        ${isGroup && conv.announcement ? `<div class="nt-announcement">${icon('info')}<strong>群公告：</strong><span>${esc(conv.announcement)}</span></div>` : ''}
        <div class="nt-messages" role="log" aria-live="polite">
          ${hasMoreBefore ? '<button type="button" class="nt-btn compact nt-load-more" data-action="load-older-messages">加载更早消息</button>' : ''}
          ${messageItems || '<div class="nt-empty"><p>还没有消息，发一条打个招呼吧。</p></div>'}
        </div>
        <div class="nt-composer" data-composer-dropzone data-conv-id="${esc(conv.id)}">
          ${renderMentionPopover()}
          <div class="nt-composer-box">
            <div class="nt-composer-toolbar">
              <button type="button" class="nt-tool-btn" data-action="pick-image">${icon('image')}<span>图片</span></button>
              <button type="button" class="nt-tool-btn" data-action="pick-file">${icon('upload')}<span>文件</span></button>
              ${isGroup ? `<button type="button" class="nt-tool-btn" data-action="trigger-mention">${icon('mention')}<span>提及成员</span></button>` : ''}
              ${isGroup ? `<button type="button" class="nt-tool-btn" data-action="open-create-solitaire">${icon('tasklist')}<span>发起接龙</span></button>` : ''}
              <input type="file" id="nt-image-input" accept="image/png,image/jpeg,image/gif,image/webp" hidden>
              <input type="file" id="nt-file-input" hidden>
            </div>
            ${pendingHtml}
            <textarea class="nt-composer-input" id="nt-composer-input" rows="2" maxlength="4000" placeholder="${isGroup ? '输入消息，输入 @ 可提及群成员，支持直接粘贴截图或拖拽文件…' : '输入私信内容，支持粘贴截图或拖拽文件…'}">${esc(state.draftText)}</textarea>
            <div class="nt-composer-foot">
              <span class="nt-composer-hint">Enter 发送 · Shift+Enter 换行 · 支持粘贴截图 / 拖拽文件</span>
              <button type="button" class="nt-btn primary compact" data-action="send-message"${state.sending ? ' disabled' : ''}>${icon('paper-airplane')}${state.sending ? '发送中…' : '发送'}</button>
            </div>
          </div>
        </div>
      </div>
      ${membersPanelHtml}
    </div>
  `;
}

function captureFocusState() {
  const activeInput = document.activeElement;
  if (!activeInput || !rootEl.contains(activeInput)) return null;
  const solForm = activeInput.closest?.('[data-sol-join-form]');
  if (solForm && activeInput.name === 'content') {
    const sid = solForm.dataset.solJoinForm;
    state.solitaireDrafts.set(sid, activeInput.value);
    return {
      kind: 'solitaire',
      sid,
      selStart: activeInput.selectionStart,
      selEnd: activeInput.selectionEnd,
    };
  }
  const selector = activeInput.matches?.('[data-sidebar-search]') ? '[data-sidebar-search]'
    : activeInput.matches?.('[data-notif-search]') ? '[data-notif-search]'
    : activeInput.id ? '#' + activeInput.id : '';
  if (!selector) return null;
  return {
    kind: 'selector',
    selector,
    selStart: activeInput.selectionStart,
    selEnd: activeInput.selectionEnd,
  };
}

function restoreFocusState(focusInfo) {
  if (!focusInfo) return;
  let target = null;
  if (focusInfo.kind === 'solitaire') {
    const form = rootEl.querySelector(`[data-sol-join-form="${CSS.escape(focusInfo.sid)}"]`);
    target = form?.querySelector('input[name="content"]') || null;
  } else if (focusInfo.kind === 'selector') {
    target = rootEl.querySelector(focusInfo.selector);
  }
  if (target) {
    target.focus();
    if (typeof target.setSelectionRange === 'function' && focusInfo.selStart != null && focusInfo.selEnd != null) {
      try { target.setSelectionRange(focusInfo.selStart, focusInfo.selEnd); } catch {}
    }
  }
}

function renderWorkspace() {
  const ws = rootEl.querySelector('.nt-workspace');
  if (!ws) {
    renderAll();
    return;
  }
  const focusInfo = captureFocusState();
  ws.classList.toggle('is-chat-box', state.mode !== 'system');
  ws.innerHTML = state.mode === 'system' ? renderSystemWorkspace() : renderChatWorkspace();
  restoreFocusState(focusInfo);
}

function updatePageHeaderInPlace() {
  const s = state.summary || { systemUnread: 0, dmUnread: 0, groupUnread: 0, quota: {} };
  const quota = s.quota || { ownedCount: 0, limit: 3, unlimited: false, canCreate: true, roleTag: '组员' };
  const quotaBadge = quota.unlimited
    ? `${quota.roleTag} · 无限制建群（已建 ${quota.ownedCount} 个）`
    : `${quota.roleTag} · 已建 ${quota.ownedCount} / ${quota.limit} 个群`;
  const quotaEl = rootEl.querySelector('.nt-page-quota');
  if (quotaEl) quotaEl.textContent = quotaBadge;
  const createBtn = rootEl.querySelector('[data-action="open-create-group"]');
  if (createBtn) {
    createBtn.disabled = !quota.canCreate;
    if (quota.canCreate) createBtn.removeAttribute('title');
    else createBtn.setAttribute('title', '普通组员最多创建 3 个群聊');
  }
  const counts = {
    system: s.systemUnread || 0,
    dm: s.dmUnread || 0,
    group: s.groupUnread || 0,
  };
  rootEl.querySelectorAll('.nt-mode-tab[data-switch-mode]').forEach((tab) => {
    const mode = tab.dataset.switchMode;
    tab.setAttribute('aria-selected', String(state.mode === mode));
    const n = counts[mode] || 0;
    let counter = tab.querySelector('.nt-counter');
    if (n > 0) {
      if (!counter) {
        counter = document.createElement('span');
        counter.className = 'nt-counter is-unread';
        tab.append(counter);
      }
      counter.textContent = n > 99 ? '99+' : String(n);
    } else if (counter) {
      counter.remove();
    }
  });
}

function renderAll() {
  const focusInfo = captureFocusState();
  const prevScroller = rootEl.querySelector('.nt-messages');
  const prevScrollTop = prevScroller ? prevScroller.scrollTop : null;
  const wasNearBottom = prevScroller
    ? (prevScroller.scrollHeight - prevScroller.scrollTop - prevScroller.clientHeight < 60)
    : true;

  const existingHead = rootEl.querySelector(':scope > .nt-page-head');
  const existingTabs = rootEl.querySelector(':scope > .nt-mode-tabs');
  const existingLayout = rootEl.querySelector(':scope > .nt-layout');
  if (existingHead && existingTabs && existingLayout) {
    updatePageHeaderInPlace();
    existingLayout.className = `nt-layout${state.mobileDetail ? ' mobile-detail' : ''}`;
    existingLayout.innerHTML = `
      ${renderSidebar()}
      <section class="nt-workspace${state.mode !== 'system' ? ' is-chat-box' : ''}" aria-label="主工作区">
        ${state.mode === 'system' ? renderSystemWorkspace() : renderChatWorkspace()}
      </section>
    `;
  } else {
    rootEl.innerHTML = `
      ${renderPageHeader()}
      <div class="nt-layout${state.mobileDetail ? ' mobile-detail' : ''}">
        ${renderSidebar()}
        <section class="nt-workspace${state.mode !== 'system' ? ' is-chat-box' : ''}" aria-label="主工作区">
          ${state.mode === 'system' ? renderSystemWorkspace() : renderChatWorkspace()}
        </section>
      </div>
    `;
  }

  const nextScroller = rootEl.querySelector('.nt-messages');
  if (nextScroller && prevScrollTop != null) {
    nextScroller.scrollTop = wasNearBottom ? nextScroller.scrollHeight : prevScrollTop;
  }

  restoreFocusState(focusInfo);
}

// ---------------------------------------------------------------------------
// Dialogs (New DM, Create Group, Invite Members, Edit Group, Create Solitaire)
// ---------------------------------------------------------------------------
function openDialog(title, bodyHtml, footHtml) {
  dialogEl.innerHTML = `
    <div class="nt-dialog-head">
      <h2 id="nt-dialog-title">${esc(title)}</h2>
      <button type="button" class="nt-btn compact ghost icon-only" data-dialog-close aria-label="关闭">${icon('x')}</button>
    </div>
    <div class="nt-dialog-body">${bodyHtml}</div>
    ${footHtml ? `<div class="nt-dialog-foot">${footHtml}</div>` : ''}
  `;
  markDialogOpened(dialogEl);
}

function renderUserOptions(users, { multi = true, filter = '', selected = new Set() } = {}) {
  const q = filter.trim().toLowerCase();
  const filtered = users.filter((u) => !q || u.name.toLowerCase().includes(q) || u.username.toLowerCase().includes(q) || u.roleLabel.includes(q));
  if (!filtered.length) return '<p class="nt-picker-empty">没有找到匹配成员</p>';
  return filtered.map((u) => {
    if (multi) {
      return `
        <label class="nt-user-option">
          <input type="checkbox" name="memberIds" value="${u.id}"${selected.has(u.id) ? ' checked' : ''}>
          ${renderAvatar({ userId: u.id, name: u.name, avatarVersion: u.avatarVersion, size: 'xs' })}
          <span>${esc(u.name)}</span>
          <span class="nt-pill">${esc(u.roleLabel)}</span>
          <small>@${esc(u.username)}</small>
        </label>
      `;
    }
    return `
      <button type="button" class="nt-user-option nt-user-option-btn" data-dialog-dm-user="${u.id}">
        ${renderAvatar({ userId: u.id, name: u.name, avatarVersion: u.avatarVersion, size: 'xs' })}
        <span>${esc(u.name)}</span>
        <span class="nt-pill">${esc(u.roleLabel)}</span>
        <small>@${esc(u.username)}</small>
      </button>
    `;
  }).join('');
}

async function openNewDmDialog() {
  const users = (await ensureUsersLoaded()).filter((u) => u.id !== state.user?.id);
  openDialog(
    '发起新私信',
    `
      <div class="nt-field">
        搜索成员
        <input type="search" id="nt-dm-picker-search" placeholder="输入姓名、用户名或职务…">
      </div>
      <div class="nt-user-picker" id="nt-dm-picker-list">${renderUserOptions(users, { multi: false })}</div>
    `,
    '<button type="button" class="nt-btn" data-dialog-close>关闭</button>'
  );
  const searchInput = document.getElementById('nt-dm-picker-search');
  const listBox = document.getElementById('nt-dm-picker-list');
  searchInput?.addEventListener('input', () => {
    listBox.innerHTML = renderUserOptions(users, { multi: false, filter: searchInput.value });
  });
}

async function openCreateGroupDialog() {
  const quota = state.summary?.quota;
  if (quota && !quota.canCreate) {
    showToast(`普通组员最多只能创建 ${quota.limit} 个群聊（当前已建 ${quota.ownedCount}/${quota.limit} 个）。`);
    return;
  }
  const users = (await ensureUsersLoaded()).filter((u) => u.id !== state.user?.id);
  const selected = new Set();
  const quotaHint = quota?.unlimited
    ? `当前身份：${quota.roleTag}（建群数量无限制）`
    : `当前身份：普通组员（已建 ${quota?.ownedCount || 0}/${quota?.limit || 3} 个群；建群后你将成为群主，仅群主可拉人/踢人）`;

  openDialog(
    '新建群聊',
    `
      <form id="nt-create-group-form" class="nt-dialog-form">
        <div class="nt-muted-note">${esc(quotaHint)}</div>
        <label class="nt-field">
          群聊名称 *
          <input type="text" name="title" maxlength="80" placeholder="例如：底盘机械联调群" required>
        </label>
        <label class="nt-field">
          群公告（选填）
          <textarea name="announcement" rows="2" maxlength="500" placeholder="可填写群说明或置顶公告"></textarea>
        </label>
        <div class="nt-field">
          邀请成员（可多选，建群后也可随时拉人）
          <input type="search" id="nt-group-picker-search" placeholder="搜索成员姓名或用户名…">
        </div>
        <div class="nt-user-picker" id="nt-group-picker-list">${renderUserOptions(users, { multi: true, selected })}</div>
      </form>
    `,
    '<button type="button" class="nt-btn" data-dialog-close>取消</button><button type="submit" form="nt-create-group-form" class="nt-btn primary">创建群聊</button>'
  );

  const searchInput = document.getElementById('nt-group-picker-search');
  const listBox = document.getElementById('nt-group-picker-list');
  listBox?.addEventListener('change', (e) => {
    const cb = e.target.closest('input[name="memberIds"]');
    if (!cb) return;
    if (cb.checked) selected.add(Number(cb.value));
    else selected.delete(Number(cb.value));
  });
  searchInput?.addEventListener('input', () => {
    listBox.innerHTML = renderUserOptions(users, { multi: true, filter: searchInput.value, selected });
  });
  document.getElementById('nt-create-group-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const title = form.elements.title.value.trim();
    const announcement = form.elements.announcement.value.trim();
    try {
      const res = await api('/groups', {
        method: 'POST',
        body: { title, announcement, memberIds: [...selected] },
      });
      dialogEl.close();
      await Promise.all([loadSummary(), loadConversations()]);
      state.mode = 'group';
      await openConversation(res.conversation.id);
      showToast(`已创建群聊「${res.conversation.title}」`);
    } catch (err) {
      showToast(err.message);
    }
  });
}

async function openInviteMembersDialog() {
  if (!state.activeDetail?.conversation?.isOwner) {
    showToast('只有群主可以拉人入群。');
    return;
  }
  const existingIds = new Set(state.activeDetail.members.map((m) => m.id));
  const candidates = (await ensureUsersLoaded()).filter((u) => !existingIds.has(u.id));
  if (!candidates.length) {
    showToast('所有成员都已经在这个群聊中了。');
    return;
  }
  const selected = new Set();
  openDialog(
    `拉人入群 · ${state.activeDetail.conversation.title}`,
    `
      <form id="nt-invite-form" class="nt-dialog-form">
        <div class="nt-field">
          搜索要拉入群聊的成员
          <input type="search" id="nt-invite-search" placeholder="输入姓名或用户名…">
        </div>
        <div class="nt-user-picker" id="nt-invite-list">${renderUserOptions(candidates, { multi: true, selected })}</div>
      </form>
    `,
    '<button type="button" class="nt-btn" data-dialog-close>取消</button><button type="submit" form="nt-invite-form" class="nt-btn primary">确认拉入</button>'
  );
  const searchInput = document.getElementById('nt-invite-search');
  const listBox = document.getElementById('nt-invite-list');
  listBox?.addEventListener('change', (e) => {
    const cb = e.target.closest('input[name="memberIds"]');
    if (!cb) return;
    if (cb.checked) selected.add(Number(cb.value));
    else selected.delete(Number(cb.value));
  });
  searchInput?.addEventListener('input', () => {
    listBox.innerHTML = renderUserOptions(candidates, { multi: true, filter: searchInput.value, selected });
  });
  document.getElementById('nt-invite-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!selected.size) {
      showToast('请至少选择一名成员。');
      return;
    }
    try {
      const res = await api(`/conversations/${encodeURIComponent(state.activeConvId)}/members`, {
        method: 'POST',
        body: { userIds: [...selected] },
      });
      dialogEl.close();
      await Promise.all([loadConversations(), openConversation(state.activeConvId)]);
      showToast(`已拉入 ${(res.addedNames || []).join('、')}`);
    } catch (err) {
      showToast(err.message);
    }
  });
}

function openEditGroupDialog() {
  const conv = state.activeDetail?.conversation;
  if (!conv?.isOwner) return;
  openDialog(
    '编辑群信息',
    `
      <form id="nt-edit-group-form" class="nt-dialog-form">
        <label class="nt-field">
          群名称 *
          <input type="text" name="title" maxlength="80" value="${esc(conv.title)}" required>
        </label>
        <label class="nt-field">
          群公告
          <textarea name="announcement" rows="3" maxlength="500">${esc(conv.announcement || '')}</textarea>
        </label>
      </form>
    `,
    '<button type="button" class="nt-btn" data-dialog-close>取消</button><button type="submit" form="nt-edit-group-form" class="nt-btn primary">保存</button>'
  );
  document.getElementById('nt-edit-group-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    try {
      await api(`/conversations/${encodeURIComponent(conv.id)}`, {
        method: 'PATCH',
        body: { title: form.elements.title.value.trim(), announcement: form.elements.announcement.value.trim() },
      });
      dialogEl.close();
      await Promise.all([loadConversations(), openConversation(conv.id, { scrollBottom: false })]);
      showToast('群信息已保存');
    } catch (err) {
      showToast(err.message);
    }
  });
}

function openCreateSolitaireDialog() {
  const conv = state.activeDetail?.conversation;
  if (!conv || conv.kind !== 'group') return;
  openDialog(
    '发起群接龙',
    `
      <form id="nt-solitaire-form" class="nt-dialog-form">
        <label class="nt-field">
          接龙主题 *
          <input type="text" name="title" maxlength="120" placeholder="例如：本周六实验室值班/装车报名" required>
        </label>
        <label class="nt-field">
          补充说明（选填）
          <textarea name="description" rows="2" maxlength="500" placeholder="填写活动时间、地点或注意事项"></textarea>
        </label>
        <label class="nt-field">
          格式示例（选填）
          <input type="text" name="example" maxlength="120" placeholder="例如：张三 - 上午 9:00-12:00">
        </label>
        <label class="nt-field">
          我的第 1 条接龙（选填）
          <input type="text" name="initialEntry" maxlength="240" value="${esc(state.user?.name || '')}">
        </label>
        <label class="nt-check-label">
          <input type="checkbox" name="allowMultiple" checked>
          允许每人填写多条接龙记录（取消勾选则每人仅保留 1 条并支持覆盖修改）
        </label>
      </form>
    `,
    '<button type="button" class="nt-btn" data-dialog-close>取消</button><button type="submit" form="nt-solitaire-form" class="nt-btn primary">发布接龙</button>'
  );
  document.getElementById('nt-solitaire-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api(`/conversations/${encodeURIComponent(conv.id)}/solitaires`, {
        method: 'POST',
        body: {
          title: f.elements.title.value.trim(),
          description: f.elements.description.value.trim(),
          example: f.elements.example.value.trim(),
          initialEntry: f.elements.initialEntry.value.trim(),
          allowMultiple: f.elements.allowMultiple.checked,
        },
      });
      dialogEl.close();
      await Promise.all([loadConversations(), openConversation(conv.id)]);
      showToast('接龙已发布');
    } catch (err) {
      showToast(err.message);
    }
  });
}

// ---------------------------------------------------------------------------
// Sending text / images / files & @mention autocomplete
// ---------------------------------------------------------------------------
function clearPendingFile(convId = state.activeConvId) {
  const targetDraft = convId ? state.drafts.get(convId) : null;
  const pf = targetDraft ? targetDraft.pendingFile : state.pendingFile;
  if (pf?.previewUrl) {
    URL.revokeObjectURL(pf.previewUrl);
  }
  if (targetDraft) targetDraft.pendingFile = null;
  if (!convId || convId === state.activeConvId) {
    state.pendingFile = null;
  }
}

function attachFileToComposer(file, forcedKind = '') {
  if (!file || !state.activeConvId || state.loadingConvId) return;
  const convId = state.activeConvId;
  clearPendingFile(convId);
  const isImage = forcedKind === 'image' || (!forcedKind && /^image\/(png|jpeg|gif|webp)$/i.test(file.type));
  const nextPending = {
    file,
    kind: isImage ? 'image' : 'file',
    previewUrl: isImage ? URL.createObjectURL(file) : '',
  };
  state.pendingFile = nextPending;
  saveDraftForConv(convId);
  renderWorkspace();
  document.getElementById('nt-composer-input')?.focus();
}

async function sendCurrentMessage() {
  if (state.sending || state.loadingConvId || !state.activeConvId || !state.activeDetail) return;
  const composerEl = rootEl.querySelector('.nt-composer');
  const boundConvId = composerEl?.dataset.convId || '';
  if (!boundConvId || boundConvId !== state.activeConvId || boundConvId !== state.activeDetail.conversation.id) return;

  const inputEl = document.getElementById('nt-composer-input');
  const bodyText = (inputEl ? inputEl.value : state.draftText).trim();
  const pending = state.pendingFile;
  const mentionIds = [...state.selectedMentionIds];
  const mentionAll = state.mentionAll;
  if (!bodyText && !pending) return;

  const sendConvId = boundConvId;
  state.sending = true;
  renderWorkspace();
  try {
    if (pending) {
      const form = new FormData();
      form.append('file', pending.file, pending.file.name || (pending.kind === 'image' ? 'image.png' : 'file'));
      form.append('kind', pending.kind);
      if (bodyText) form.append('body', bodyText);
      if (mentionIds.length) form.append('mentions', JSON.stringify(mentionIds));
      if (mentionAll) form.append('mentionAll', 'true');
      await api(`/conversations/${encodeURIComponent(sendConvId)}/upload`, {
        method: 'POST',
        body: form,
      });
      clearPendingFile(sendConvId);
    } else {
      await api(`/conversations/${encodeURIComponent(sendConvId)}/messages`, {
        method: 'POST',
        body: {
          body: bodyText,
          mentions: mentionIds,
          mentionAll,
        },
      });
    }
    const sentDraft = getDraft(sendConvId);
    if (sentDraft) {
      sentDraft.text = '';
      sentDraft.selectedMentionIds.clear();
      sentDraft.mentionAll = false;
    }
    if (state.activeConvId === sendConvId) {
      state.draftText = '';
      state.selectedMentionIds.clear();
      state.mentionAll = false;
      state.mentionOpen = false;
      await Promise.all([loadConversations(), openConversation(sendConvId, { scrollBottom: true })]);
      document.getElementById('nt-composer-input')?.focus();
    } else {
      await loadConversations();
      renderAll();
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    state.sending = false;
    renderWorkspace();
  }
}

function updateMentionStateFromTextarea(ta) {
  if (!ta || state.activeDetail?.conversation?.kind !== 'group') {
    state.mentionOpen = false;
    return;
  }
  const pos = ta.selectionStart ?? ta.value.length;
  const before = ta.value.slice(0, pos);
  const match = /(?:^|[\s([（【，。；：、])@([^\s@()\[\]（）【】，。；：、]{0,30})$/.exec(before);
  if (match) {
    state.mentionOpen = true;
    state.mentionQuery = match[1];
    state.mentionStartIndex = pos - match[1].length - 1;
    state.mentionCursor = 0;
  } else {
    state.mentionOpen = false;
    state.mentionQuery = '';
    state.mentionStartIndex = -1;
  }
  const popParent = rootEl.querySelector('.nt-composer');
  if (popParent) {
    const existing = popParent.querySelector('.nt-mention-pop');
    const html = renderMentionPopover();
    if (existing) existing.remove();
    if (html) popParent.insertAdjacentHTML('afterbegin', html);
  }
}

function applyMentionSelection(pickKey) {
  const ta = document.getElementById('nt-composer-input');
  if (!ta) return;
  const candidates = getMentionCandidates();
  const chosen = pickKey === 'all'
    ? candidates.find((c) => c.all)
    : candidates.find((c) => !c.all && String(c.id) === String(pickKey));
  if (!chosen) return;

  const insertLabel = chosen.all ? '@所有人 ' : `@${chosen.name} `;
  const start = state.mentionStartIndex >= 0 ? state.mentionStartIndex : ta.selectionStart;
  const end = ta.selectionStart;
  const nextVal = ta.value.slice(0, start) + insertLabel + ta.value.slice(end);
  ta.value = nextVal;
  state.draftText = nextVal;
  if (chosen.all) state.mentionAll = true;
  else state.selectedMentionIds.add(chosen.id);
  if (state.activeConvId) saveDraftForConv(state.activeConvId);

  state.mentionOpen = false;
  state.mentionQuery = '';
  state.mentionStartIndex = -1;
  const nextPos = start + insertLabel.length;
  ta.focus();
  ta.setSelectionRange(nextPos, nextPos);
  rootEl.querySelector('.nt-mention-pop')?.remove();
}

// ---------------------------------------------------------------------------
// SSE Live Connection
// ---------------------------------------------------------------------------
function scheduleLiveSync(eventType, payload) {
  clearTimeout(sseRefreshTimer);
  sseRefreshTimer = setTimeout(async () => {
    try {
      await loadSummary();
      await loadConversations();
      if (state.mode === 'system' && eventType === 'notification') {
        await loadNotifications(false);
      } else if (state.activeConvId && eventType === 'chat') {
        if (payload?.action === 'group_dissolved' && payload.conversationId === state.activeConvId) {
          showToast('该群聊已被群主解散');
          state.activeConvId = null;
          state.activeDetail = null;
          renderAll();
        } else if (payload?.action === 'member_kicked' && payload.conversationId === state.activeConvId && payload.targetUserId === state.user?.id) {
          showToast('你已被群主移出该群聊');
          state.activeConvId = null;
          state.activeDetail = null;
          renderAll();
        } else if (!payload?.conversationId || payload.conversationId === state.activeConvId) {
          await openConversation(state.activeConvId, { scrollBottom: false, markRead: document.visibilityState === 'visible' });
        } else {
          renderAll();
        }
      } else {
        renderAll();
      }
    } catch {}
  }, 180);
}

function applyDmReadReceipt(payload) {
  const convId = payload?.conversationId;
  const lastRead = Number(payload?.lastReadMessageId || 0);
  if (!convId || lastRead <= 0) return;
  let changed = false;
  for (const c of state.conversations) {
    if (c.id === convId && c.kind === 'dm' && c.peerLastReadMessageId !== null && c.peerLastReadMessageId !== undefined) {
      const next = Math.max(Number(c.peerLastReadMessageId || 0), lastRead);
      if (next !== c.peerLastReadMessageId) {
        c.peerLastReadMessageId = next;
        c.lastMessageReadByPeer = Boolean(c.lastMessageBySelf && c.lastMessageId > 0 && next >= c.lastMessageId);
        changed = true;
      }
    }
  }
  const activeConv = state.activeDetail?.conversation;
  if (activeConv && activeConv.id === convId && activeConv.kind === 'dm' && activeConv.peerLastReadMessageId !== null && activeConv.peerLastReadMessageId !== undefined) {
    const next = Math.max(Number(activeConv.peerLastReadMessageId || 0), lastRead);
    if (next !== activeConv.peerLastReadMessageId) {
      activeConv.peerLastReadMessageId = next;
      activeConv.lastMessageReadByPeer = Boolean(activeConv.lastMessageBySelf && activeConv.lastMessageId > 0 && next >= activeConv.lastMessageId);
      for (const m of state.activeDetail.messages || []) {
        if (m.senderId === state.user?.id) {
          m.readByPeer = Number(m.id) <= next;
        }
      }
      changed = true;
    }
  }
  if (changed) renderAll();
}

let sseHideTimer = null;
function disconnectSse() {
  clearTimeout(sseReconnectTimer);
  clearTimeout(sseHideTimer);
  sseHideTimer = null;
  if (sse) {
    try { sse.close(); } catch {}
    sse = null;
  }
}

function connectSse() {
  disconnectSse();
  if (document.hidden || !state.session?.user) return;
  try {
    sse = new EventSource('/api/notifications/stream');
    for (const evt of ['notification', 'chat', 'summary']) {
      sse.addEventListener(evt, (e) => {
        let payload = {};
        try { payload = JSON.parse(e.data || '{}'); } catch {}
        if (evt === 'chat' && payload?.action === 'read_receipt') {
          applyDmReadReceipt(payload);
          return;
        }
        scheduleLiveSync(evt, payload);
      });
    }
    sse.addEventListener('superseded', disconnectSse);
    sse.onerror = () => {
      try { sse?.close(); } catch {}
      sse = null;
      clearTimeout(sseReconnectTimer);
      if (!document.hidden && state.session?.user) {
        sseReconnectTimer = setTimeout(connectSse, 5000);
      }
    };
  } catch {
    if (!document.hidden && state.session?.user) {
      sseReconnectTimer = setTimeout(connectSse, 8000);
    }
  }
}
window.addEventListener('beforeunload', disconnectSse);
window.addEventListener('pagehide', disconnectSse);
window.addEventListener('pageshow', (e) => { if (e.persisted && state.session?.user) connectSse(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(sseHideTimer);
    sseHideTimer = setTimeout(disconnectSse, 15000);
  } else {
    clearTimeout(sseHideTimer);
    sseHideTimer = null;
    if (state.session?.user && !sse) {
      connectSse();
      scheduleLiveSync('summary', {});
    }
  }
});
window.addEventListener('focus', () => {
  if (!document.hidden && state.session?.user && !sse) connectSse();
});

// ---------------------------------------------------------------------------
// Route Parsing (#category/..., #dm, #groups, #chat/..., #dm-user/...)
// ---------------------------------------------------------------------------
async function applyHashRoute() {
  const hash = location.hash.replace(/^#\/?/, '');
  if (!hash) {
    state.mode = 'system';
    state.category = 'all';
    await loadNotifications(false);
    return;
  }
  const chatMatch = /^chat\/([a-f0-9-]{36})$/.exec(hash);
  if (chatMatch) {
    await openConversation(chatMatch[1]);
    return;
  }
  const dmUserMatch = /^dm-user\/([1-9]\d*)$/.exec(hash);
  if (dmUserMatch) {
    await openDmWithUser(Number(dmUserMatch[1]));
    return;
  }
  const catMatch = /^category\/([a-z_]+)$/.exec(hash);
  if (catMatch && CATEGORIES.some((c) => c.id === catMatch[1])) {
    state.mode = 'system';
    state.category = catMatch[1];
    state.mobileDetail = true;
    await loadNotifications(false);
    return;
  }
  if (hash === 'dm') {
    state.mode = 'dm';
    await ensureUsersLoaded();
    renderAll();
    return;
  }
  if (hash === 'groups' || hash === 'group') {
    state.mode = 'group';
    renderAll();
    return;
  }
  await loadNotifications(false);
}

// ---------------------------------------------------------------------------
// Global Event Delegation
// ---------------------------------------------------------------------------
rootEl.addEventListener('click', async (event) => {
  const target = event.target;

  const backBtn = target.closest('[data-mobile-back]');
  if (backBtn) {
    state.mobileDetail = false;
    renderAll();
    return;
  }

  const modeBtn = target.closest('[data-switch-mode]');
  if (modeBtn) {
    const nextMode = modeBtn.dataset.switchMode;
    if (state.activeDetail?.conversation?.id) {
      saveDraftForConv(state.activeDetail.conversation.id);
    }
    state.mode = nextMode;
    state.mobileDetail = false;
    state.sidebarQuery = '';
    rootEl.querySelectorAll('.nt-mode-tab').forEach((btn) => {
      btn.setAttribute('aria-selected', String(btn.dataset.switchMode === nextMode));
    });
    if (nextMode === 'system') {
      state.convLoadSeq++;
      state.loadingConvId = null;
      history.replaceState(null, '', state.category === 'all' ? '#/' : `#category/${state.category}`);
      await loadNotifications(false);
    } else if (nextMode === 'dm') {
      history.replaceState(null, '', '#dm');
      await Promise.all([ensureUsersLoaded(), loadConversations()]);
      if (state.activeDetail?.conversation?.kind !== 'dm') {
        state.convLoadSeq++;
        state.loadingConvId = null;
        state.activeDetail = null;
        state.activeConvId = null;
        loadDraftForConv(null);
      }
      renderAll();
    } else {
      history.replaceState(null, '', '#groups');
      await loadConversations();
      if (state.activeDetail?.conversation?.kind !== 'group') {
        state.convLoadSeq++;
        state.loadingConvId = null;
        state.activeDetail = null;
        state.activeConvId = null;
        loadDraftForConv(null);
      }
      renderAll();
    }
    return;
  }

  const catBtn = target.closest('[data-select-category]');
  if (catBtn) {
    state.mode = 'system';
    state.category = catBtn.dataset.selectCategory;
    state.mobileDetail = true;
    rootEl.querySelectorAll('.nt-cat-item').forEach((btn) => {
      if (btn.dataset.selectCategory === state.category) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    history.replaceState(null, '', state.category === 'all' ? '#/' : `#category/${state.category}`);
    await loadNotifications(false);
    return;
  }

  const filterBtn = target.closest('[data-notif-filter]');
  if (filterBtn) {
    const nextUnread = filterBtn.dataset.notifFilter === 'unread';
    if (state.unreadOnly !== nextUnread) {
      state.unreadOnly = nextUnread;
      await loadNotifications(false);
    }
    return;
  }

  const convBtn = target.closest('[data-open-conv]');
  if (convBtn) {
    await openConversation(convBtn.dataset.openConv);
    return;
  }

  const startDmBtn = target.closest('[data-start-dm]');
  if (startDmBtn) {
    await openDmWithUser(Number(startDmBtn.dataset.startDm));
    return;
  }

  const openNotifLink = target.closest('a[data-open-notif]');
  if (openNotifLink && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    const id = Number(openNotifLink.dataset.openNotif);
    const dest = openNotifLink.dataset.link || openNotifLink.getAttribute('href');
    try {
      const res = await api('/read', { method: 'POST', body: { action: 'read', id } });
      broadcastSummary(res.summary);
      const item = state.notifications.find((n) => n.id === id);
      if (item) item.isRead = true;
    } catch {}
    if (dest && dest.startsWith('/notifications/#chat/')) {
      const cid = decodeURIComponent(dest.slice('/notifications/#chat/'.length));
      await loadConversations();
      await openConversation(cid);
    } else if (dest) {
      location.assign(dest);
    }
    return;
  }

  const toggleReadBtn = target.closest('[data-toggle-read]');
  if (toggleReadBtn) {
    const id = Number(toggleReadBtn.dataset.toggleRead);
    const nextAction = toggleReadBtn.dataset.nextAction;
    try {
      const res = await api('/read', { method: 'POST', body: { action: nextAction, id } });
      broadcastSummary(res.summary);
      const item = state.notifications.find((n) => n.id === id);
      if (item) item.isRead = nextAction === 'read';
      if (state.unreadOnly && nextAction === 'read') {
        state.notifications = state.notifications.filter((n) => n.id !== id);
        state.notifTotal = Math.max(0, state.notifTotal - 1);
      }
      renderAll();
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  const previewImg = target.closest('[data-preview-img]');
  if (previewImg) {
    const src = previewImg.dataset.previewImg;
    const dl = previewImg.dataset.previewDownload;
    const name = previewImg.dataset.previewName || '图片';
    lightboxEl.innerHTML = `
      <img src="${esc(src)}" alt="${esc(name)}">
      <div class="nt-lightbox-bar">
        <span>${esc(name)}</span>
        <div class="nt-row-gap-8">
          <a class="nt-btn compact" href="${esc(dl)}" download="${esc(name)}">下载原图</a>
          <button type="button" class="nt-btn compact primary" data-lightbox-close>关闭</button>
        </div>
      </div>
    `;
    markDialogOpened(lightboxEl);
    return;
  }

  const pickMentionBtn = target.closest('[data-pick-mention]');
  if (pickMentionBtn) {
    applyMentionSelection(pickMentionBtn.dataset.pickMention);
    return;
  }

  const kickBtn = target.closest('[data-kick-member]');
  if (kickBtn) {
    const uid = Number(kickBtn.dataset.kickMember);
    const name = kickBtn.dataset.kickName;
    if (!confirm(`确定要将「${name}」移出群聊吗？`)) return;
    try {
      await api(`/conversations/${encodeURIComponent(state.activeConvId)}/members/${uid}`, { method: 'DELETE' });
      await Promise.all([loadConversations(), openConversation(state.activeConvId, { scrollBottom: false })]);
      showToast(`已将 ${name} 移出群聊`);
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  // Solitaire actions
  const solCopyBtn = target.closest('[data-sol-copy]');
  if (solCopyBtn) {
    const sid = solCopyBtn.dataset.solCopy;
    const msg = state.activeDetail?.messages.find((m) => m.solitaire?.id === sid);
    if (msg?.solitaire) {
      const s = msg.solitaire;
      const lines = [`#接龙 ${s.title}`];
      if (s.description) lines.push(s.description);
      s.entries.forEach((e) => lines.push(`${e.ordinal}. ${e.content}`));
      navigator.clipboard?.writeText(lines.join('\n')).then(
        () => showToast('已复制接龙文本到剪贴板'),
        () => showToast('复制失败，请手动选择复制')
      );
    }
    return;
  }

  const solToggleBtn = target.closest('[data-sol-toggle]');
  if (solToggleBtn) {
    const sid = solToggleBtn.dataset.solToggle;
    const nextStatus = solToggleBtn.dataset.nextStatus;
    try {
      const res = await api(`/solitaires/${encodeURIComponent(sid)}`, {
        method: 'PATCH',
        body: { status: nextStatus },
      });
      const msg = state.activeDetail?.messages.find((m) => m.solitaire?.id === sid);
      if (msg) msg.solitaire = res.solitaire;
      renderWorkspace();
      showToast(nextStatus === 'closed' ? '接龙已截止' : '接龙已重新开放');
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  const solEditBtn = target.closest('[data-sol-edit]');
  if (solEditBtn) {
    const sid = solEditBtn.dataset.solEdit;
    const eid = Number(solEditBtn.dataset.entryId);
    const oldText = solEditBtn.dataset.entryText || '';
    const nextText = prompt('修改接龙内容：', oldText);
    if (nextText === null || !nextText.trim() || nextText.trim() === oldText) return;
    try {
      const res = await api(`/solitaires/${encodeURIComponent(sid)}/entries/${eid}`, {
        method: 'PATCH',
        body: { content: nextText.trim() },
      });
      const msg = state.activeDetail?.messages.find((m) => m.solitaire?.id === sid);
      if (msg) msg.solitaire = res.solitaire;
      renderWorkspace();
      showToast('已更新接龙条目');
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  const solDelBtn = target.closest('[data-sol-delete]');
  if (solDelBtn) {
    const sid = solDelBtn.dataset.solDelete;
    const eid = Number(solDelBtn.dataset.entryId);
    if (!confirm('确定删除这条接龙记录吗？')) return;
    try {
      const res = await api(`/solitaires/${encodeURIComponent(sid)}/entries/${eid}`, { method: 'DELETE' });
      const msg = state.activeDetail?.messages.find((m) => m.solitaire?.id === sid);
      if (msg) msg.solitaire = res.solitaire;
      renderWorkspace();
      showToast('已删除接龙条目');
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  const actionBtn = target.closest('[data-action]');
  if (!actionBtn) return;
  const action = actionBtn.dataset.action;

  if (action === 'open-new-dm') return void openNewDmDialog();
  if (action === 'open-create-group') return void openCreateGroupDialog();
  if (action === 'open-invite-members') return void openInviteMembersDialog();
  if (action === 'open-edit-group') return void openEditGroupDialog();
  if (action === 'open-create-solitaire') return void openCreateSolitaireDialog();
  if (action === 'toggle-members') {
    state.showMembersPanel = !state.showMembersPanel;
    renderWorkspace();
    return;
  }
  if (action === 'read-category') {
    try {
      const res = await api('/read', { method: 'POST', body: { action: 'read-all', category: state.category } });
      broadcastSummary(res.summary);
      await loadNotifications(false);
      showToast('已全部标为已读');
    } catch (err) {
      showToast(err.message);
    }
    return;
  }
  if (action === 'refresh-notifications') return void loadNotifications(false);
  if (action === 'load-more-notifs') return void loadNotifications(true);
  if (action === 'load-older-messages') return void loadOlderMessages();
  if (action === 'send-message') return void sendCurrentMessage();
  if (action === 'clear-pending-file') {
    clearPendingFile();
    renderWorkspace();
    return;
  }
  if (action === 'pick-image') {
    document.getElementById('nt-image-input')?.click();
    return;
  }
  if (action === 'pick-file') {
    document.getElementById('nt-file-input')?.click();
    return;
  }
  if (action === 'trigger-mention') {
    const ta = document.getElementById('nt-composer-input');
    if (ta) {
      const pos = ta.selectionStart ?? ta.value.length;
      const prefix = ta.value.slice(0, pos);
      const needsSpace = prefix.length > 0 && !/\s$/.test(prefix);
      const inserted = (needsSpace ? ' ' : '') + '@';
      ta.value = prefix + inserted + ta.value.slice(pos);
      state.draftText = ta.value;
      const nextPos = pos + inserted.length;
      ta.focus();
      ta.setSelectionRange(nextPos, nextPos);
      updateMentionStateFromTextarea(ta);
    }
    return;
  }
  if (action === 'leave-group') {
    if (!confirm(`确定退出群聊「${state.activeDetail?.conversation?.title}」吗？`)) return;
    try {
      await api(`/conversations/${encodeURIComponent(state.activeConvId)}/leave`, { method: 'POST', body: {} });
      state.activeConvId = null;
      state.activeDetail = null;
      state.showMembersPanel = false;
      await Promise.all([loadSummary(), loadConversations()]);
      renderAll();
      showToast('已退出群聊');
    } catch (err) {
      showToast(err.message);
    }
    return;
  }
  if (action === 'dissolve-group') {
    if (!confirm(`确定解散群聊「${state.activeDetail?.conversation?.title}」吗？解散后成员将无法继续在此群发言。`)) return;
    try {
      await api(`/conversations/${encodeURIComponent(state.activeConvId)}`, { method: 'DELETE' });
      state.activeConvId = null;
      state.activeDetail = null;
      state.showMembersPanel = false;
      await Promise.all([loadSummary(), loadConversations()]);
      renderAll();
      showToast('群聊已解散');
    } catch (err) {
      showToast(err.message);
    }
    return;
  }
});

rootEl.addEventListener('submit', async (event) => {
  const solForm = event.target.closest('[data-sol-join-form]');
  if (!solForm) return;
  event.preventDefault();
  const sid = solForm.dataset.solJoinForm;
  const input = solForm.elements.content;
  const content = input.value.trim();
  if (!content) return;
  const btn = solForm.querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/solitaires/${encodeURIComponent(sid)}/entries`, {
      method: 'POST',
      body: { content },
    });
    state.solitaireDrafts.delete(sid);
    const msg = state.activeDetail?.messages.find((m) => m.solitaire?.id === sid);
    if (msg) msg.solitaire = res.solitaire;
    renderWorkspace();
    showToast('接龙成功');
  } catch (err) {
    showToast(err.message);
    if (btn) btn.disabled = false;
  }
});

rootEl.addEventListener('input', (event) => {
  const target = event.target;
  if (target.matches('[data-sidebar-search]')) {
    state.sidebarQuery = target.value;
    renderAll();
    return;
  }
  if (target.matches('[data-notif-search]')) {
    state.notifQuery = target.value;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => loadNotifications(false), 260);
    return;
  }
  const solForm = target.closest?.('[data-sol-join-form]');
  if (solForm && target.name === 'content') {
    state.solitaireDrafts.set(solForm.dataset.solJoinForm, target.value);
    return;
  }
  if (target.id === 'nt-composer-input') {
    state.draftText = target.value;
    if (state.activeConvId) saveDraftForConv(state.activeConvId);
    updateMentionStateFromTextarea(target);
  }
});

rootEl.addEventListener('change', (event) => {
  const target = event.target;
  if (target.matches('[data-notif-unread-only]')) {
    state.unreadOnly = target.checked;
    loadNotifications(false);
    return;
  }
  if (target.id === 'nt-image-input' && target.files?.[0]) {
    attachFileToComposer(target.files[0], 'image');
    target.value = '';
    return;
  }
  if (target.id === 'nt-file-input' && target.files?.[0]) {
    attachFileToComposer(target.files[0], 'file');
    target.value = '';
  }
});

rootEl.addEventListener('keydown', (event) => {
  const ta = event.target;
  if (ta.id !== 'nt-composer-input') return;

  if (state.mentionOpen) {
    const candidates = getMentionCandidates();
    if (candidates.length) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        state.mentionCursor = (state.mentionCursor + 1) % candidates.length;
        const pop = rootEl.querySelector('.nt-mention-pop');
        if (pop) pop.outerHTML = renderMentionPopover();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        state.mentionCursor = (state.mentionCursor - 1 + candidates.length) % candidates.length;
        const pop = rootEl.querySelector('.nt-mention-pop');
        if (pop) pop.outerHTML = renderMentionPopover();
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const chosen = candidates[Math.min(state.mentionCursor, candidates.length - 1)];
        applyMentionSelection(chosen.all ? 'all' : String(chosen.id));
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        state.mentionOpen = false;
        rootEl.querySelector('.nt-mention-pop')?.remove();
        return;
      }
    }
  }

  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendCurrentMessage();
  }
});

// Paste image support (Ctrl+V screenshot)
rootEl.addEventListener('paste', (event) => {
  if (event.target.id !== 'nt-composer-input') return;
  const items = event.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.kind === 'file') {
      const file = item.getAsFile();
      if (file) {
        event.preventDefault();
        attachFileToComposer(file, file.type.startsWith('image/') ? 'image' : 'file');
        return;
      }
    }
  }
});

// Drag-and-drop file/image upload into composer
rootEl.addEventListener('dragover', (event) => {
  const zone = event.target.closest('[data-composer-dropzone]');
  if (!zone) return;
  event.preventDefault();
  zone.classList.add('is-dragover');
});
rootEl.addEventListener('dragleave', (event) => {
  const zone = event.target.closest('[data-composer-dropzone]');
  if (zone && !zone.contains(event.relatedTarget)) zone.classList.remove('is-dragover');
});
rootEl.addEventListener('drop', (event) => {
  const zone = event.target.closest('[data-composer-dropzone]');
  if (!zone) return;
  event.preventDefault();
  zone.classList.remove('is-dragover');
  const file = event.dataTransfer?.files?.[0];
  if (file) attachFileToComposer(file);
});

// Dialogs close & DM selection
dialogEl.addEventListener('click', (event) => {
  if (event.target.closest('[data-dialog-close]') || isDialogBackdropClick(dialogEl, event)) {
    dialogEl.close();
    return;
  }
  const pickDm = event.target.closest('[data-dialog-dm-user]');
  if (pickDm) {
    const uid = Number(pickDm.dataset.dialogDmUser);
    dialogEl.close();
    openDmWithUser(uid);
  }
});
lightboxEl.addEventListener('click', (event) => {
  if (event.target.closest('[data-lightbox-close]') || isDialogBackdropClick(lightboxEl, event)) {
    lightboxEl.close();
  }
});

window.addEventListener('hashchange', () => {
  applyHashRoute().catch(() => {});
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    loadSummary().catch(() => {});
    if (state.activeConvId) {
      openConversation(state.activeConvId, { scrollBottom: false, markRead: true }).catch(() => {});
    }
  }
});

// Boot
async function boot() {
  try {
    await Promise.all([loadSummary(), loadConversations(), ensureUsersLoaded()]);
    await applyHashRoute();
    connectSse();
  } catch (err) {
    rootEl.innerHTML = `<div class="nt-empty"><h3>无法加载通知中心</h3><p>${esc(err.message)}</p></div>`;
  }
}

boot();
