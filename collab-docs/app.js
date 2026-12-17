import {
  isDialogBackdropClick,
  markDialogOpened,
  shellIcon as icon,
  trackDialogBackdropPointer,
} from '/ui/navigation.js';

const app = document.querySelector('#collab-docs-app');
const dialog = document.querySelector('#cd-dialog');
const lightbox = document.querySelector('#cd-lightbox');
trackDialogBackdropPointer(lightbox);
const toastEl = document.querySelector('#cd-toast');

const esc = value =>
  String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

const enc = encodeURIComponent;
const peerId = Math.random().toString(36).slice(2, 10);

function formatTime(iso) {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  return new Date(ms).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

let toastTimer = null;
function toast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3200);
}

async function api(path, options = {}) {
  const res = await fetch('/api/collab-docs' + path, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    signal: options.signal,
    ...(options.rawBody !== undefined
      ? { headers: options.headers || { 'Content-Type': 'application/octet-stream' }, body: options.rawBody }
      : options.data !== undefined
        ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.data) }
        : {}),
  });
  let payload = null;
  try { payload = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(payload?.error || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return payload;
}

const state = {
  space: '',
  category: '',
  docType: '',
  vehicleTag: '',
  q: '',
  sheetSearch: '',
  workspace: null,
  workspaceDirty: true,
  doc: null,
  editing: false,
  splitPreview: true,
  remoteNewerVersion: null,
  editDraft: null,
};

let renderSeq = 0;
let abortCtrl = null;
let presenceTimer = null;

function stopPresenceLoop() {
  clearInterval(presenceTimer);
  presenceTimer = null;
}

function editScopeLabel(scope) {
  if (scope === 'group_only') return '本组成员协同编辑';
  if (scope === 'author_only') return '创建人与组长可编辑';
  return '全员可协同编辑';
}

function safeHref(raw) {
  const s = String(raw || '').trim();
  if (/^https?:\/\//i.test(s) || (s.startsWith('/') && !s.startsWith('//'))) return s;
  return '';
}

function renderInlineMd(text) {
  let out = '';
  const pattern = /(!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)|`([^`\n]+)`|\*\*([^*]+)\*\*|~~([^~]+)~~|\*([^*\n]+)\*|https?:\/\/[^\s<>"')]+)/g;
  let last = 0;
  let m;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) out += esc(text.slice(last, m.index));
    const tok = m[0];
    if (m[2] !== undefined && m[3] !== undefined) {
      const url = safeHref(m[3]);
      if (url) {
        out += `<img class="cd-inline-img" src="${esc(url)}" alt="${esc(m[2])}" data-zoom-src="${esc(url)}" data-zoom-alt="${esc(m[2] || '文档配图')}" loading="lazy">`;
      } else {
        out += esc(tok);
      }
    } else if (m[4] !== undefined && m[5] !== undefined) {
      const url = safeHref(m[5]);
      if (url) {
        const ext = /^https?:\/\//i.test(url) ? ' target="_blank" rel="noopener noreferrer"' : '';
        out += `<a href="${esc(url)}"${ext}>${esc(m[4])}</a>`;
      } else {
        out += esc(m[4]);
      }
    } else if (m[6] !== undefined) {
      out += `<code>${esc(m[6])}</code>`;
    } else if (m[7] !== undefined) {
      out += `<strong>${esc(m[7])}</strong>`;
    } else if (m[8] !== undefined) {
      out += `<del>${esc(m[8])}</del>`;
    } else if (m[9] !== undefined) {
      out += `<em>${esc(m[9])}</em>`;
    } else {
      const clean = tok.replace(/[.,;:!?。，；：！？]+$/, '');
      const trail = tok.slice(clean.length);
      out += `<a href="${esc(clean)}" target="_blank" rel="noopener noreferrer">${esc(clean)}</a>${esc(trail)}`;
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out += esc(text.slice(last));
  return out;
}

function renderMarkdown(raw, { interactiveTasks = false } = {}) {
  const source = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!source) {
    return { html: '<p class="cd-doc-excerpt">暂未填写正文说明。</p>', headings: [] };
  }
  const lines = source.split('\n');
  const headings = [];
  let html = '';
  let checkboxIdx = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    // 1. Fenced code block
    if (/^\s*```/.test(line)) {
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      html += `<pre><code>${esc(codeLines.join('\n'))}</code></pre>`;
      continue;
    }

    // 2. Heading
    const hm = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (hm) {
      const level = hm[1].length;
      const text = hm[2].trim();
      const hid = `cd-h-${headings.length + 1}`;
      if (level <= 3) headings.push({ id: hid, level, text });
      html += `<h${level} id="${hid}">${renderInlineMd(text)}</h${level}>`;
      i++;
      continue;
    }

    // 3. Callout / Blockquote
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const first = qLines[0] || '';
      const cm = /^\[!(TIP|WARNING|IMPORTANT|NOTE)\]\s*(.*)$/i.exec(first);
      if (cm) {
        const kind = cm[1].toLowerCase();
        const labelMap = { tip: '经验提示', warning: '避坑警告', important: '关键规范', note: '补充说明' };
        const rest = [cm[2], ...qLines.slice(1)].filter(Boolean).map(renderInlineMd).join('<br>');
        html += `<div class="cd-callout ${kind}"><div class="cd-callout-title">${icon(kind === 'tip' ? 'light-bulb' : 'info')}${labelMap[kind] || '提示'}</div>${rest ? `<div>${rest}</div>` : ''}</div>`;
      } else {
        html += `<blockquote>${qLines.map(renderInlineMd).join('<br>')}</blockquote>`;
      }
      continue;
    }

    // 4. Markdown Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(lines[i + 1])
    ) {
      const splitCells = rowStr =>
        rowStr.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const headers = splitCells(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        bodyRows.push(splitCells(lines[i]));
        i++;
      }
      html += `<div class="cd-md-table-wrap"><table><thead><tr>${headers.map(h => `<th>${renderInlineMd(h)}</th>`).join('')}</tr></thead><tbody>${bodyRows.map(r => `<tr>${headers.map((_, ci) => `<td>${renderInlineMd(r[ci] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
      continue;
    }

    // 5. Unordered / Task List
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const rawItem = lines[i].replace(/^\s*[-*]\s+/, '');
        const tm = /^\[([ xX])\]\s+(.*)$/.exec(rawItem);
        if (tm) {
          const checked = tm[1].toLowerCase() === 'x';
          const curIdx = checkboxIdx++;
          items.push(
            `<li class="cd-task-li${checked ? ' is-checked' : ''}"><input type="checkbox" ${checked ? 'checked' : ''} ${interactiveTasks ? `data-toggle-task="${curIdx}"` : 'disabled'} aria-label="检查项 ${curIdx + 1}"><span>${renderInlineMd(tm[2])}</span></li>`
          );
        } else {
          items.push(`<li>${renderInlineMd(rawItem)}</li>`);
        }
        i++;
      }
      html += `<ul>${items.join('')}</ul>`;
      continue;
    }

    // 6. Ordered List
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i++;
      }
      html += `<ol>${items.join('')}</ol>`;
      continue;
    }

    // 7. Paragraph
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^(#{1,4})\s+/.test(lines[i].trim()) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      pLines.push(lines[i]);
      i++;
    }
    html += `<p>${pLines.map(renderInlineMd).join('<br>')}</p>`;
  }

  return { html, headings };
}

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [pathPart, qs] = raw.split('?');
  const params = new URLSearchParams(qs || '');
  const parts = pathPart.split('/').filter(Boolean);
  if (parts[0] === 'doc' && /^[1-9]\d*$/.test(parts[1] || '')) {
    return { view: 'doc', id: Number(parts[1]), params };
  }
  return { view: 'home', params };
}

function buildHomeHash(overrides = {}) {
  const next = {
    space: state.space,
    category: state.category,
    docType: state.docType,
    vehicleTag: state.vehicleTag,
    q: state.q,
    ...overrides,
  };
  const qs = new URLSearchParams();
  if (next.space) qs.set('space', next.space);
  if (next.category) qs.set('category', next.category);
  if (next.docType) qs.set('docType', next.docType);
  if (next.vehicleTag) qs.set('vehicleTag', next.vehicleTag);
  if (next.q) qs.set('q', next.q);
  const s = qs.toString();
  return s ? `#home?${s}` : '#home';
}

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

function buildDocTree(docs) {
  const byId = new Map(docs.map(d => [d.id, d]));
  const childrenMap = new Map();
  const roots = [];
  for (const d of docs) {
    if (d.parentId && byId.has(d.parentId)) {
      if (!childrenMap.has(d.parentId)) childrenMap.set(d.parentId, []);
      childrenMap.get(d.parentId).push(d);
    } else {
      roots.push(d);
    }
  }
  const flat = [];
  const walk = (list, depth) => {
    for (const item of list) {
      flat.push({ item, depth: Math.min(2, depth) });
      const kids = childrenMap.get(item.id);
      if (kids?.length) walk(kids, depth + 1);
    }
  };
  walk(roots, 0);
  return flat;
}

function renderSidebar(ws, activeDocId = null) {
  const totalAll = (ws.spaceStats || []).reduce((acc, s) => acc + s.total, 0);
  const treeSource = state.space
    ? ws.docs.filter(d => d.spaceName === state.space)
    : ws.docs;
  const flatTree = buildDocTree(treeSource).slice(0, 120);

  return `<aside class="cd-sidebar">
    <section class="cd-side-card">
      <div class="cd-side-head">
        <span>知识库空间</span>
        <span>${ws.spaces.length} 个空间</span>
      </div>
      <div class="cd-space-list">
        <button type="button" class="cd-nav-btn${!state.space ? ' active' : ''}" data-pick-space="">
          <span class="cd-nav-label">${icon('globe')}<span>全部组别空间</span></span>
          <span class="cd-count">${totalAll}</span>
        </button>
        ${(ws.spaceStats || []).map(sp => `
          <button type="button" class="cd-nav-btn${state.space === sp.spaceName ? ' active' : ''}" data-pick-space="${esc(sp.spaceName)}">
            <span class="cd-nav-label">${icon(sp.spaceName === '机械组' ? 'gear' : 'book')}<span>${esc(sp.spaceName)}</span></span>
            <span class="cd-count">${sp.total}</span>
          </button>
        `).join('')}
      </div>
    </section>

    <section class="cd-side-card">
      <div class="cd-side-head">
        <span>${esc(state.space || '全站')}目录树</span>
        <button type="button" class="cd-btn compact" data-open-create="blank_doc">${icon('plus')}新建</button>
      </div>
      <div class="cd-tree-list">
        ${flatTree.length
          ? flatTree.map(({ item, depth }) => `
              <a class="cd-tree-item depth-${depth}${activeDocId === item.id ? ' active' : ''}" href="#doc/${item.id}" title="${esc(item.title)}">
                ${icon(item.docType === 'sheet' ? 'table' : 'file')}
                <span class="cd-tree-title">${esc(item.title)}</span>
                ${item.pinned ? icon('pin') : ''}
                ${item.onlineCount > 0 ? '<span class="cd-online-dot" title="有人正在协作查看"></span>' : ''}
              </a>
            `).join('')
          : '<p class="cd-loading">当前空间暂无文档</p>'}
      </div>
    </section>
  </aside>`;
}

function renderHome(ws) {
  const activeSpaceLabel = state.space ? `${state.space} · 协作经验库` : '协作文档与经验知识库';
  const catOptions = state.space
    ? (ws.categoriesBySpace?.[state.space] || [])
    : [...new Set(Object.values(ws.categoriesBySpace || {}).flat())];

  const templatesHtml = `<section class="cd-tpl-section">
    <div class="cd-tpl-head">
      <h2>${icon('light-bulb')}一键从经验模板创建（支持腾讯文档式富文本协作 &amp; 轻流式多维参数台账）</h2>
      <span>所有成员均可直接创建与协同维护</span>
    </div>
    <div class="cd-tpl-grid">
      ${(ws.templates || []).map(tpl => `
        <button type="button" class="cd-tpl-card" data-open-create="${esc(tpl.id)}">
          <div class="cd-tpl-card-top">
            <span class="cd-badge ${tpl.docType === 'sheet' ? 'sheet' : 'doc'}">${icon(tpl.docType === 'sheet' ? 'table' : 'file')}${esc(tpl.badge)}</span>
            ${tpl.defaultSpace ? `<span class="cd-badge space">${esc(tpl.defaultSpace)}</span>` : ''}
          </div>
          <strong>${esc(tpl.title)}</strong>
          <p>${esc(tpl.summary)}</p>
        </button>
      `).join('')}
    </div>
  </section>`;

  const docsHtml = ws.docs.length
    ? `<div class="cd-doc-grid">${ws.docs.map(d => `
        <article class="cd-doc-card${d.pinned ? ' is-pinned' : ''}">
          <div class="cd-doc-card-head">
            <div class="cd-doc-title-wrap">
              ${d.pinned ? `<span class="cd-badge amber">${icon('pin')}置顶</span>` : ''}
              <span class="cd-badge space">${esc(d.spaceName)}</span>
              <span class="cd-badge ${d.docType === 'sheet' ? 'sheet' : 'doc'}">${icon(d.docType === 'sheet' ? 'table' : 'file')}${d.docType === 'sheet' ? '轻流结构化表' : '协作文档'}</span>
              ${d.category ? `<span class="cd-badge">${esc(d.category)}</span>` : ''}
              ${d.vehicleTag ? `<span class="cd-badge">${esc(d.vehicleTag)}</span>` : ''}
              <a class="cd-doc-link" href="#doc/${d.id}">${esc(d.title)}</a>
            </div>
            <span class="cd-badge">v${d.version}</span>
          </div>
          ${d.excerpt ? `<p class="cd-doc-excerpt">${esc(d.excerpt)}</p>` : ''}
          <div class="cd-doc-meta">
            <span>创建：${esc(d.authorName)}</span>
            <span>·</span>
            <span>最近协同：${esc(d.lastEditorName)} 于 ${esc(formatTime(d.updatedAt))}</span>
            ${d.docType === 'sheet' ? `<span>· ${d.rowCount} 条台账记录</span>` : ''}
            ${d.commentCount > 0 ? `<span>· ${d.commentCount} 条评论</span>` : ''}
            ${d.onlineCount > 0 ? `<span class="cd-badge doc">${d.onlineCount} 人在线</span>` : ''}
            ${d.tags.map(t => `<span class="cd-badge">#${esc(t)}</span>`).join('')}
          </div>
        </article>
      `).join('')}</div>`
    : `<div class="cd-empty">
        ${icon('book')}
        <strong>${state.space ? `「${esc(state.space)}」暂未沉淀协作文档` : '当前筛选条件下暂无协作文档'}</strong>
        <p>点击上方机械经验模板或下方按钮，即可建立第一篇团队共享经验文档或多维参数表。</p>
        <div class="cd-head-actions">
          <button type="button" class="cd-btn primary" data-open-create="mech_experience">${icon('plus')}新建机械经验文档</button>
          <button type="button" class="cd-btn accent" data-open-create="mech_sheet">${icon('table')}新建轻流结构化表</button>
        </div>
      </div>`;

  app.innerHTML = `
    <header class="cd-page-head">
      <div class="cd-page-title">
        <h1>${icon('book')}${esc(activeSpaceLabel)}</h1>
        <p>沉淀机械结构设计、加工公差、标准件选型与各组研发经验——支持富文本章节大纲、粘贴配图、轻流式多维表格与多人版本回溯</p>
      </div>
      <div class="cd-head-actions">
        <button type="button" class="cd-btn" data-refresh-home>${icon('sync')}刷新</button>
        <button type="button" class="cd-btn accent" data-open-create="mech_sheet">${icon('table')}新建结构化表</button>
        <button type="button" class="cd-btn primary" data-open-create="mech_experience">${icon('plus')}新建协作文档</button>
      </div>
    </header>
    <div class="cd-workspace">
      ${renderSidebar(ws, null)}
      <section class="cd-content">
        ${templatesHtml}
        <div class="cd-toolbar">
          <form id="cd-search-form" class="cd-search-box">
            ${icon('search')}
            <input name="q" type="search" value="${esc(state.q)}" placeholder="搜索经验标题、正文关键词、公差参数、标签或贡献人…" aria-label="搜索协作文档">
          </form>
          <select id="cd-type-filter" aria-label="按文档形态筛选">
            <option value="">全部形态</option>
            <option value="doc"${state.docType === 'doc' ? ' selected' : ''}>协作文档（富文本）</option>
            <option value="sheet"${state.docType === 'sheet' ? ' selected' : ''}>轻流结构化表</option>
          </select>
          <select id="cd-cat-filter" aria-label="按经验分类筛选">
            <option value="">全部分类</option>
            ${catOptions.map(c => `<option value="${esc(c)}"${state.category === c ? ' selected' : ''}>${esc(c)}</option>`).join('')}
          </select>
          <select id="cd-vehicle-filter" aria-label="按适用车型或机构筛选">
            <option value="">全部车型/机构</option>
            ${(ws.vehiclePresets || []).map(v => `<option value="${esc(v)}"${state.vehicleTag === v ? ' selected' : ''}>${esc(v)}</option>`).join('')}
          </select>
        </div>
        ${docsHtml}
      </section>
    </div>`;
}

function renderSheetBlock(doc) {
  const table = doc.tableData || { columns: [], rows: [] };
  if (!table.columns?.length && doc.docType !== 'sheet') return '';

  const q = state.sheetSearch.trim().toLowerCase();
  const filteredRows = q
    ? (table.rows || []).filter(r =>
        table.columns.some(c => String(r.cells?.[c.id] ?? '').toLowerCase().includes(q))
      )
    : (table.rows || []);

  const tableHtml = table.columns?.length
    ? `<div class="cd-sheet-wrap">
        <table class="cd-sheet-table">
          <thead>
            <tr>
              <th>#</th>
              ${table.columns.map(c => `<th>${esc(c.name)}</th>`).join('')}
              ${doc.canEdit ? '<th>操作</th>' : ''}
            </tr>
          </thead>
          <tbody>
            ${filteredRows.length
              ? filteredRows.map((row, idx) => `
                  <tr data-sheet-row="${esc(row.id)}">
                    <td>${idx + 1}</td>
                    ${table.columns.map(col => {
                      const val = row.cells?.[col.id];
                      if (col.type === 'checkbox') {
                        return `<td><input type="checkbox" ${val ? 'checked' : ''} ${doc.canEdit ? `data-sheet-check data-row-id="${esc(row.id)}" data-col-id="${esc(col.id)}"` : 'disabled'} aria-label="${esc(col.name)}"></td>`;
                      }
                      if (!doc.canEdit) {
                        if (col.type === 'url' && safeHref(val)) {
                          return `<td><a href="${esc(safeHref(val))}" target="_blank" rel="noopener noreferrer">${esc(val)}</a></td>`;
                        }
                        return `<td>${col.type === 'select' && val ? `<span class="cd-badge">${esc(val)}</span>` : esc(val ?? '')}</td>`;
                      }
                      if (col.type === 'select' && Array.isArray(col.options) && col.options.length) {
                        const opts = col.options.includes(val) || !val ? col.options : [val, ...col.options];
                        return `<td><select class="cd-sheet-cell-select" data-sheet-cell data-row-id="${esc(row.id)}" data-col-id="${esc(col.id)}" aria-label="${esc(col.name)}"><option value="">—</option>${opts.map(o => `<option value="${esc(o)}"${val === o ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select></td>`;
                      }
                      return `<td><input class="cd-sheet-cell-input" type="${col.type === 'number' ? 'number' : 'text'}" value="${esc(val ?? '')}" placeholder="点击填写…" data-sheet-cell data-row-id="${esc(row.id)}" data-col-id="${esc(col.id)}" aria-label="${esc(col.name)}"></td>`;
                    }).join('')}
                    ${doc.canEdit ? `<td><button type="button" class="cd-btn compact danger" data-sheet-del-row="${esc(row.id)}">删除</button></td>` : ''}
                  </tr>
                `).join('')
              : `<tr><td colspan="${table.columns.length + (doc.canEdit ? 2 : 1)}" class="cd-loading">暂无匹配的台账记录</td></tr>`}
          </tbody>
        </table>
      </div>`
    : `<p class="cd-doc-excerpt">尚未配置字段列，点击右上角「编辑文档」可自由定义多维表字段。</p>`;

  return `<section class="cd-sheet-section" aria-label="结构化经验数据表">
    <div class="cd-sheet-head">
      <h2>${icon('table')}结构化经验台账（共 ${(table.rows || []).length} 条记录）</h2>
      <div class="cd-sheet-controls">
        <input type="search" class="cd-sheet-filter-input" id="cd-sheet-search" value="${esc(state.sheetSearch)}" placeholder="筛选表内记录…" aria-label="筛选表内记录">
        ${doc.canEdit && table.columns?.length ? `<button type="button" class="cd-btn compact primary" data-sheet-add-row>${icon('plus')}新增一行</button>` : ''}
        ${doc.canEdit ? `<button type="button" class="cd-btn compact" data-start-edit>${icon('sliders')}配置列字段</button>` : ''}
      </div>
    </div>
    ${tableHtml}
  </section>`;
}

function initEditDraft(doc) {
  const clonedCols = (doc.tableData?.columns || []).map(c => ({
    ...c,
    optionsText: Array.isArray(c.options) ? c.options.join(', ') : '',
  }));
  const clonedRows = (doc.tableData?.rows || []).map(r => ({
    id: r.id,
    cells: { ...(r.cells || {}) },
  }));
  state.editDraft = {
    title: doc.title,
    spaceName: doc.spaceName,
    parentId: doc.parentId || '',
    category: doc.category || '',
    vehicleTag: doc.vehicleTag || '',
    tagsText: (doc.tags || []).join(', '),
    editScope: doc.editScope || 'team_all',
    contentMd: doc.contentMd || '',
    summary: '',
    columns: clonedCols,
    rows: clonedRows,
  };
}

function renderEditorView(doc, ws) {
  if (!state.editDraft) initEditDraft(doc);
  const d = state.editDraft;
  const catPresets = ws.categoriesBySpace?.[d.spaceName] || [];
  const sameSpaceParents = (ws.docs || []).filter(x => x.spaceName === d.spaceName && x.id !== doc.id);
  const preview = renderMarkdown(d.contentMd, { interactiveTasks: false });

  const tableEditorHtml = (doc.docType === 'sheet' || d.columns.length > 0)
    ? `<section class="cd-col-builder">
        <div class="cd-sheet-head">
          <strong>${icon('table')}轻流式结构化字段列配置（${d.columns.length} 列）</strong>
          <div class="cd-head-actions">
            <button type="button" class="cd-btn compact" data-ed-add-col>${icon('plus')}添加字段列</button>
            ${d.columns.length ? `<button type="button" class="cd-btn compact primary" data-ed-add-row>${icon('plus')}添加数据行</button>` : ''}
          </div>
        </div>
        ${d.columns.map((col, ci) => `
          <div class="cd-col-row">
            <input type="text" value="${esc(col.name)}" placeholder="列名称（如：配合公差）" data-ed-col-name="${ci}" aria-label="列 ${ci + 1} 名称">
            <select data-ed-col-type="${ci}" aria-label="列 ${ci + 1} 类型">
              <option value="text"${col.type === 'text' ? ' selected' : ''}>文本</option>
              <option value="select"${col.type === 'select' ? ' selected' : ''}>单选标签</option>
              <option value="number"${col.type === 'number' ? ' selected' : ''}>数字</option>
              <option value="checkbox"${col.type === 'checkbox' ? ' selected' : ''}>复选框</option>
              <option value="url"${col.type === 'url' ? ' selected' : ''}>链接</option>
            </select>
            <input type="text" value="${esc(col.optionsText || '')}" placeholder="${col.type === 'select' ? '下拉选项（逗号分隔）' : '无需配置选项'}" ${col.type === 'select' ? '' : 'disabled'} data-ed-col-opts="${ci}" aria-label="列 ${ci + 1} 选项">
            <button type="button" class="cd-btn compact danger" data-ed-del-col="${ci}">移除列</button>
          </div>
        `).join('')}
      </section>`
    : `<div><button type="button" class="cd-btn compact accent" data-ed-add-col>${icon('table')}在此文档中启用轻流式结构化数据表</button></div>`;

  return `<form id="cd-edit-form" class="cd-editor-pane">
    <div class="cd-form-grid">
      <label class="cd-field full">文档标题 *
        <input name="title" value="${esc(d.title)}" maxlength="160" required>
      </label>
      <label class="cd-field">所属空间
        <select name="spaceName" ${doc.canManage ? '' : 'disabled'}>
          ${ws.spaces.map(sp => `<option value="${esc(sp)}"${d.spaceName === sp ? ' selected' : ''}>${esc(sp)}</option>`).join('')}
        </select>
      </label>
      <label class="cd-field">上级目录文档（选填）
        <select name="parentId">
          <option value="">（作为空间顶层文档）</option>
          ${sameSpaceParents.map(p => `<option value="${p.id}"${Number(d.parentId) === p.id ? ' selected' : ''}>${esc(p.title)}</option>`).join('')}
        </select>
      </label>
      <label class="cd-field">经验分类
        <input name="category" list="cd-cat-datalist" value="${esc(d.category)}" maxlength="60" placeholder="选择或输入分类">
        <datalist id="cd-cat-datalist">${catPresets.map(c => `<option value="${esc(c)}"></option>`).join('')}</datalist>
      </label>
      <label class="cd-field">适用车型 / 机构
        <input name="vehicleTag" list="cd-veh-datalist" value="${esc(d.vehicleTag)}" maxlength="60" placeholder="例如：全车通用 / 步兵 / 云台">
        <datalist id="cd-veh-datalist">${(ws.vehiclePresets || []).map(v => `<option value="${esc(v)}"></option>`).join('')}</datalist>
      </label>
      <label class="cd-field">标签（逗号分隔）
        <input name="tagsText" value="${esc(d.tagsText)}" maxlength="200" placeholder="例如：轴承, 公差, CNC">
      </label>
      <label class="cd-field">协同编辑权限
        <select name="editScope" ${doc.canManage ? '' : 'disabled'}>
          <option value="team_all"${d.editScope === 'team_all' ? ' selected' : ''}>全员可协同编辑（推荐）</option>
          <option value="group_only"${d.editScope === 'group_only' ? ' selected' : ''}>本空间组成员可编辑</option>
          <option value="author_only"${d.editScope === 'author_only' ? ' selected' : ''}>仅创建人与组长可编辑</option>
        </select>
      </label>
    </div>

    ${tableEditorHtml}

    <div class="cd-editor-box">
      <div class="cd-editor-toolbar">
        <div class="cd-tool-group">
          <button type="button" class="cd-tool-btn" data-md-tool="h2">H2 章节</button>
          <button type="button" class="cd-tool-btn" data-md-tool="h3">H3 小节</button>
          <button type="button" class="cd-tool-btn" data-md-tool="bold">加粗</button>
          <button type="button" class="cd-tool-btn" data-md-tool="code">代码块</button>
          <button type="button" class="cd-tool-btn" data-md-tool="tip">经验提示框</button>
          <button type="button" class="cd-tool-btn" data-md-tool="warning">避坑警告框</button>
          <button type="button" class="cd-tool-btn" data-md-tool="task">检查清单</button>
          <button type="button" class="cd-tool-btn" data-md-tool="table">Markdown 表格</button>
          <button type="button" class="cd-tool-btn" data-pick-img>${icon('image')}插入/粘贴配图</button>
          <input id="cd-img-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
        </div>
        <div class="cd-tool-group">
          <button type="button" class="cd-tool-btn" data-toggle-split>${state.splitPreview ? '隐藏右侧预览' : '开启分屏预览'}</button>
        </div>
      </div>
      <div class="cd-split-editor${state.splitPreview ? '' : ' write-only'}">
        <textarea id="cd-md-editor" name="contentMd" class="cd-md-textarea" placeholder="支持 Markdown 排版、任务清单（- [ ]）、提示框（> [!TIP]），可直接 Ctrl+V 粘贴剪贴板截图或拖拽图片上传…">${esc(d.contentMd)}</textarea>
        ${state.splitPreview ? `<div id="cd-live-preview" class="cd-live-preview cd-md">${preview.html}</div>` : ''}
      </div>
    </div>

    <div class="cd-form-grid">
      <label class="cd-field full">本次修订说明（选填，保存在历史版本记录中；支持 Ctrl+S 快捷保存）
        <input name="summary" value="${esc(d.summary)}" maxlength="140" placeholder="例如：补充 6704ZZ 薄壁轴承座公差实测经验">
      </label>
    </div>
    <div class="cd-head-actions">
      <button type="button" class="cd-btn" data-cancel-edit>取消编辑</button>
      <button type="submit" class="cd-btn primary">${icon('check')}保存发布（当前 v${doc.version}）</button>
    </div>
  </form>`;
}

function renderCollaboratorPills(collaborators = []) {
  if (!collaborators.length) return '';
  return `<div class="cd-presence-bar" aria-label="当前在线协作成员">
    ${collaborators.slice(0, 6).map(p => {
      const cIdx = Math.abs(Number(p.userId) || 0) % 6;
      return `<span class="cd-peer-pill cd-peer-c${cIdx}" title="${esc(p.name)}（${p.mode === 'editing' ? '正在编辑' : '正在阅读'}）">${esc(p.name)}${p.mode === 'editing' ? ' · 编辑中' : ''}</span>`;
    }).join('')}
  </div>`;
}

function renderDocDetail(doc, ws) {
  const parentDoc = doc.parentId ? ws.docs.find(x => x.id === doc.parentId) : null;
  const parsed = renderMarkdown(doc.contentMd, { interactiveTasks: Boolean(doc.canEdit && !state.editing) });
  const hasToc = !state.editing && parsed.headings.length >= 2;

  const remoteBanner = state.remoteNewerVersion && state.remoteNewerVersion > doc.version
    ? `<div class="cd-remote-update-banner">
        <span>${icon('sync')}协作成员刚将本文档更新至 <strong>v${state.remoteNewerVersion}</strong></span>
        <button type="button" class="cd-btn compact primary" data-reload-doc>同步最新内容</button>
      </div>`
    : '';

  const subdocsHtml = !state.editing && doc.children?.length
    ? `<section class="cd-subdocs-box">
        <h3>${icon('file-directory-fill')}下级子文档（${doc.children.length}）</h3>
        <div class="cd-tpl-grid">
          ${doc.children.map(ch => `
            <a class="cd-tpl-card" href="#doc/${ch.id}">
              <span class="cd-badge ${ch.docType === 'sheet' ? 'sheet' : 'doc'}">${ch.docType === 'sheet' ? '结构化表' : '子文档'}</span>
              <strong>${esc(ch.title)}</strong>
              <p>更新于 ${esc(formatTime(ch.updatedAt))}</p>
            </a>
          `).join('')}
        </div>
      </section>`
    : '';

  const commentsHtml = !state.editing
    ? `<section class="cd-comments-box">
        <h3>${icon('comment')}经验讨论与补充（${(doc.comments || []).length}）</h3>
        ${(doc.comments || []).length
          ? `<div class="cd-comment-list">${doc.comments.map(c => `
              <div class="cd-comment-item">
                <div class="cd-comment-head">
                  <span><strong>${esc(c.authorName)}</strong> · ${esc(formatTime(c.createdAt))}</span>
                  ${(c.userId === ws.user.id || doc.canManage) ? `<button type="button" class="cd-btn compact danger" data-del-comment="${c.id}">删除</button>` : ''}
                </div>
                <div>${renderInlineMd(c.body)}</div>
              </div>
            `).join('')}</div>`
          : '<p class="cd-doc-excerpt">暂无评论，欢迎补充实测反馈或 @队友 一起完善。</p>'}
        <form id="cd-comment-form" class="cd-comment-form">
          <input name="body" maxlength="3000" required placeholder="写下经验补充、疑问或 @用户名 提醒队友…">
          <button type="submit" class="cd-btn primary">发表评论</button>
        </form>
      </section>`
    : '';

  const bodySection = state.editing
    ? renderEditorView(doc, ws)
    : `<div class="cd-doc-body-wrap${hasToc ? '' : ' no-toc'}">
        <div class="cd-doc-article">
          ${doc.docType === 'sheet' ? renderSheetBlock(doc) : ''}
          ${(doc.contentMd?.trim() || doc.docType === 'doc') ? `<div class="cd-md">${parsed.html}</div>` : ''}
          ${doc.docType !== 'sheet' && doc.tableData?.columns?.length ? renderSheetBlock(doc) : ''}
        </div>
        ${hasToc ? `<aside class="cd-toc-pane">
          <h3>本页大纲</h3>
          <nav class="cd-toc-list">
            ${parsed.headings.map(h => `<a class="cd-toc-link lvl-${h.level}" href="#${esc(h.id)}" data-toc-jump="${esc(h.id)}">${esc(h.text)}</a>`).join('')}
          </nav>
        </aside>` : ''}
      </div>`;

  const canPin = ws.user.isAdmin || doc.canManage;

  app.innerHTML = `
    <div class="cd-workspace">
      ${renderSidebar(ws, doc.id)}
      <section class="cd-doc-shell">
        <header class="cd-doc-topbar">
          <div class="cd-crumb">
            <a href="${esc(buildHomeHash({ space: doc.spaceName }))}">${icon('arrow-left')}返回列表</a>
            <span>/</span>
            <span class="cd-badge space">${esc(doc.spaceName)}</span>
            ${parentDoc ? `<span>/</span><a href="#doc/${parentDoc.id}">${esc(parentDoc.title)}</a>` : ''}
            <span class="cd-badge ${doc.docType === 'sheet' ? 'sheet' : 'doc'}">${doc.docType === 'sheet' ? '轻流结构化表' : '协作文档'}</span>
            <span class="cd-badge">v${doc.version}</span>
          </div>
          <div class="cd-head-actions">
            <div id="cd-presence-slot">${renderCollaboratorPills(doc.collaborators)}</div>
            ${!state.editing && doc.canEdit ? `<button type="button" class="cd-btn primary compact" data-start-edit>${icon('pencil')}协同编辑</button>` : ''}
            ${!state.editing ? `<button type="button" class="cd-btn compact" data-create-child="${doc.id}">${icon('plus')}新建子文档</button>` : ''}
            <button type="button" class="cd-btn compact" data-open-history>${icon('history')}历史版本 (${(doc.revisions || []).length})</button>
            <button type="button" class="cd-btn compact" data-export-md>${icon('download')}导出</button>
            ${canPin && !state.editing ? `<button type="button" class="cd-btn compact" data-toggle-pin>${icon('pin')}${doc.pinned ? '取消置顶' : '置顶'}</button>` : ''}
            ${doc.canDelete && !state.editing ? `<button type="button" class="cd-btn compact danger" data-delete-doc>${icon('trash')}删除</button>` : ''}
          </div>
        </header>
        ${remoteBanner}
        <div class="cd-doc-hero">
          <h1>${esc(doc.title)}</h1>
          <div class="cd-props-grid">
            <span class="cd-prop-item">创建人：<strong>${esc(doc.authorName)}</strong></span>
            <span class="cd-prop-item">最后协同：<strong>${esc(doc.lastEditorName)}</strong>（${esc(formatTime(doc.updatedAt))}）</span>
            ${doc.category ? `<span class="cd-prop-item">分类：<span class="cd-badge">${esc(doc.category)}</span></span>` : ''}
            ${doc.vehicleTag ? `<span class="cd-prop-item">适用车型/机构：<span class="cd-badge">${esc(doc.vehicleTag)}</span></span>` : ''}
            <span class="cd-prop-item">权限：<span class="cd-badge">${esc(editScopeLabel(doc.editScope))}</span></span>
            ${(doc.tags || []).map(t => `<span class="cd-badge">#${esc(t)}</span>`).join('')}
          </div>
        </div>
        ${bodySection}
        ${subdocsHtml}
        ${commentsHtml}
      </section>
    </div>`;
}

function startPresenceLoop(docId) {
  stopPresenceLoop();
  const beat = async () => {
    if (!state.doc || state.doc.id !== docId) return;
    try {
      const res = await api(`/${docId}/presence`, {
        method: 'POST',
        data: { peerId, mode: state.editing ? 'editing' : 'viewing' },
      });
      if (!state.doc || state.doc.id !== docId) return;
      const slot = document.querySelector('#cd-presence-slot');
      if (slot) slot.innerHTML = renderCollaboratorPills(res.collaborators || []);
      if (res.currentVersion > state.doc.version && state.remoteNewerVersion !== res.currentVersion) {
        state.remoteNewerVersion = res.currentVersion;
        if (!state.editing) {
          // 阅读模式下自动无感刷新到队友刚保存的最新版本
          const fresh = await api(`/${docId}`);
          if (state.doc?.id === docId && !state.editing) {
            state.doc = fresh.doc;
            state.remoteNewerVersion = null;
            renderDocDetail(state.doc, state.workspace);
          }
        }
      }
    } catch {}
  };
  beat();
  presenceTimer = setInterval(beat, 10000);
}

function openCreateModal(templateId = 'mech_experience', parentId = '') {
  const ws = state.workspace;
  if (!ws) return;
  const templates = ws.templates || [];
  let chosenTpl = templates.find(t => t.id === templateId) || templates[0];
  let chosenSpace = state.space || chosenTpl?.defaultSpace || ws.defaultSpace || '机械组';
  let chosenParent = parentId ? String(parentId) : '';
  if (chosenParent) {
    const pDoc = ws.docs.find(d => String(d.id) === chosenParent);
    if (pDoc) chosenSpace = pDoc.spaceName;
  }

  function draw(errMsg = '', preserved = {}) {
    const catList = ws.categoriesBySpace?.[chosenSpace] || [];
    const parents = ws.docs.filter(d => d.spaceName === chosenSpace);
    const titleVal = preserved.title ?? chosenTpl?.defaultDocTitle ?? '';
    const catVal = preserved.category ?? chosenTpl?.category ?? '';
    const vehVal = preserved.vehicleTag ?? chosenTpl?.vehicleTag ?? '';
    const scopeVal = preserved.editScope ?? 'team_all';

    dialog.innerHTML = `
      <header class="cd-dialog-head">
        <h2 id="cd-dialog-title">新建协作文档 / 经验台账</h2>
        <button type="button" class="cd-btn icon-only" data-close-dialog aria-label="关闭">${icon('x')}</button>
      </header>
      <form id="cd-create-form" class="cd-dialog-body">
        <label class="cd-field">选择模板
          <select name="templateId">
            ${templates.map(t => `<option value="${esc(t.id)}"${chosenTpl?.id === t.id ? ' selected' : ''}>${esc(t.title)}（${t.docType === 'sheet' ? '轻流结构化表' : '富文本文档'}）</option>`).join('')}
          </select>
        </label>
        <div class="cd-form-grid">
          <label class="cd-field">所属空间
            <select name="spaceName">
              ${ws.spaces.map(sp => `<option value="${esc(sp)}"${chosenSpace === sp ? ' selected' : ''}>${esc(sp)}</option>`).join('')}
            </select>
          </label>
          <label class="cd-field">上级目录文档（选填）
            <select name="parentId">
              <option value="">（空间顶层文档）</option>
              ${parents.map(p => `<option value="${p.id}"${String(p.id) === String(chosenParent) ? ' selected' : ''}>${esc(p.title)}</option>`).join('')}
            </select>
          </label>
          <label class="cd-field">经验分类
            <input name="category" list="cd-modal-cats" value="${esc(catVal)}" maxlength="60" placeholder="如：结构与机构设计">
            <datalist id="cd-modal-cats">${catList.map(c => `<option value="${esc(c)}"></option>`).join('')}</datalist>
          </label>
          <label class="cd-field">适用车型 / 机构
            <input name="vehicleTag" list="cd-modal-vehs" value="${esc(vehVal)}" maxlength="60" placeholder="如：全车通用 / 步兵">
            <datalist id="cd-modal-vehs">${(ws.vehiclePresets || []).map(v => `<option value="${esc(v)}"></option>`).join('')}</datalist>
          </label>
        </div>
        <label class="cd-field">文档标题 *
          <input name="title" value="${esc(titleVal)}" maxlength="160" required placeholder="例如：步兵云台 Pitch 轴轴承座配合与走线避坑经验">
        </label>
        <div class="cd-form-grid">
          <label class="cd-field">标签（选填，逗号分隔）
            <input name="tags" value="${esc(preserved.tags ?? '')}" maxlength="160" placeholder="如：轴承, 公差, 7075">
          </label>
          <label class="cd-field">协同编辑权限
            <select name="editScope">
              <option value="team_all"${scopeVal === 'team_all' ? ' selected' : ''}>全员可协同编辑（推荐）</option>
              <option value="group_only"${scopeVal === 'group_only' ? ' selected' : ''}>仅本空间组成员可编辑</option>
              <option value="author_only"${scopeVal === 'author_only' ? ' selected' : ''}>仅创建人与组长可编辑</option>
            </select>
          </label>
        </div>
        ${errMsg ? `<p class="cd-error" role="alert">${esc(errMsg)}</p>` : ''}
        <div class="cd-dialog-foot">
          <button type="button" class="cd-btn" data-close-dialog>取消</button>
          <button type="submit" class="cd-btn primary">${icon('plus')}创建并进入编辑</button>
        </div>
      </form>`;
  }

  draw();
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('input[name="title"]')?.focus();

  dialog.onchange = ev => {
    const form = dialog.querySelector('#cd-create-form');
    if (!form) return;
    if (ev.target.name === 'templateId') {
      const nextTpl = templates.find(t => t.id === ev.target.value);
      const prevTitle = form.elements.title.value.trim();
      const wasDefault = !prevTitle || prevTitle === (chosenTpl?.defaultDocTitle || '');
      chosenTpl = nextTpl || chosenTpl;
      if (!state.space && chosenTpl?.defaultSpace) chosenSpace = chosenTpl.defaultSpace;
      draw('', {
        title: wasDefault ? (chosenTpl?.defaultDocTitle || '') : prevTitle,
        category: chosenTpl?.category || form.elements.category.value,
        vehicleTag: chosenTpl?.vehicleTag || form.elements.vehicleTag.value,
        tags: form.elements.tags.value,
        editScope: form.elements.editScope.value,
      });
    } else if (ev.target.name === 'spaceName') {
      chosenSpace = ev.target.value;
      chosenParent = '';
      draw('', {
        title: form.elements.title.value,
        category: form.elements.category.value,
        vehicleTag: form.elements.vehicleTag.value,
        tags: form.elements.tags.value,
        editScope: form.elements.editScope.value,
      });
    } else if (ev.target.name === 'parentId') {
      chosenParent = ev.target.value;
    }
  };

  dialog.onsubmit = async ev => {
    if (ev.target.id !== 'cd-create-form') return;
    ev.preventDefault();
    const f = ev.target.elements;
    const submitBtn = ev.target.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    try {
      const { doc } = await api('', {
        method: 'POST',
        data: {
          templateId: f.templateId.value,
          spaceName: f.spaceName.value,
          parentId: f.parentId.value ? Number(f.parentId.value) : null,
          title: f.title.value.trim(),
          category: f.category.value.trim(),
          vehicleTag: f.vehicleTag.value.trim(),
          tags: f.tags.value,
          editScope: f.editScope.value,
        },
      });
      state.workspaceDirty = true;
      dialog.close();
      state.editing = doc.docType === 'doc';
      state.editDraft = null;
      toast(`已创建「${doc.title}」`);
      go(`#doc/${doc.id}`);
    } catch (err) {
      draw(err.message, {
        title: f.title.value,
        category: f.category.value,
        vehicleTag: f.vehicleTag.value,
        tags: f.tags.value,
        editScope: f.editScope.value,
      });
    }
  };
}

function openHistoryModal(doc) {
  const revs = doc.revisions || [];
  dialog.innerHTML = `
    <header class="cd-dialog-head">
      <h2 id="cd-dialog-title">历史版本记录 · ${esc(doc.title)}</h2>
      <button type="button" class="cd-btn icon-only" data-close-dialog aria-label="关闭">${icon('x')}</button>
    </header>
    <div class="cd-dialog-body">
      ${revs.length
        ? `<div class="cd-rev-list">${revs.map(r => `
            <div class="cd-rev-item">
              <div>
                <strong>v${r.version}</strong> · ${esc(r.editorName)} · <span class="cd-doc-excerpt">${esc(formatTime(r.createdAt))}</span>
                <div class="cd-doc-excerpt">${esc(r.summary || '协同更新')}</div>
              </div>
              <div class="cd-head-actions">
                ${doc.canEdit && r.version !== doc.version ? `<button type="button" class="cd-btn compact primary" data-restore-rev="${r.id}">恢复此版本</button>` : '<span class="cd-badge doc">当前版本</span>'}
              </div>
            </div>
          `).join('')}</div>`
        : '<p class="cd-loading">暂无历史版本</p>'}
    </div>`;
  if (!dialog.open) dialog.showModal();
}

dialog?.addEventListener('click', async ev => {
  if (ev.target.closest('[data-close-dialog]')) {
    dialog.close();
    return;
  }
  const restoreBtn = ev.target.closest('[data-restore-rev]');
  if (restoreBtn && state.doc) {
    const revId = Number(restoreBtn.dataset.restoreRev);
    restoreBtn.disabled = true;
    try {
      const { doc } = await api(`/${state.doc.id}/actions`, {
        method: 'POST',
        data: { action: 'restore_revision', revisionId: revId },
      });
      state.doc = doc;
      state.editing = false;
      state.editDraft = null;
      state.workspaceDirty = true;
      dialog.close();
      toast(`已恢复至历史版本（生成最新 v${doc.version}）`);
      renderDocDetail(state.doc, state.workspace);
    } catch (err) {
      toast(err.message);
      restoreBtn.disabled = false;
    }
  }
});

lightbox?.addEventListener('click', ev => {
  if (ev.target.closest('[data-close-lightbox]') || isDialogBackdropClick(lightbox, ev)) {
    lightbox.close();
  }
});

async function uploadAndInsertImage(file) {
  if (!file) return;
  const textarea = document.querySelector('#cd-md-editor');
  if (!textarea) return;
  toast('正在上传文档配图…');
  try {
    const docParam = state.doc?.id ? `&docId=${state.doc.id}` : '';
    const { file: saved } = await api(`/images?name=${enc(file.name || 'image.png')}${docParam}`, {
      method: 'POST',
      rawBody: file,
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
    });
    const snippet = `\n![${(file.name || '经验配图').replace(/[[\]]/g, '')}](${saved.url})\n`;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    textarea.value = textarea.value.slice(0, start) + snippet + textarea.value.slice(end);
    if (state.editDraft) state.editDraft.contentMd = textarea.value;
    const previewEl = document.querySelector('#cd-live-preview');
    if (previewEl) previewEl.innerHTML = renderMarkdown(textarea.value).html;
    toast('配图已上传并插入正文');
  } catch (err) {
    toast(err.message);
  }
}

function applyMarkdownTool(tool) {
  const textarea = document.querySelector('#cd-md-editor');
  if (!textarea) return;
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  const sel = textarea.value.slice(start, end);
  let insert = '';
  switch (tool) {
    case 'h2': insert = `\n## ${sel || '章节标题'}\n`; break;
    case 'h3': insert = `\n### ${sel || '小节标题'}\n`; break;
    case 'bold': insert = `**${sel || '重点内容'}**`; break;
    case 'code': insert = `\n\`\`\`c\n${sel || '// 代码或配置片段'}\n\`\`\`\n`; break;
    case 'tip': insert = `\n> [!TIP] ${sel || '经验结论与推荐做法'}\n`; break;
    case 'warning': insert = `\n> [!WARNING] ${sel || '避坑提示与失效教训'}\n`; break;
    case 'task': insert = `\n- [ ] ${sel || '待核对检查项'}\n`; break;
    case 'table':
      insert = `\n| 部位 / 项目 | 推荐规格 / 参数 | 注意事项 |\n| --- | --- | --- |\n| 示例项 | H7 / M3×8 | 涂乐泰 243 螺纹胶 |\n`;
      break;
    default: return;
  }
  textarea.value = textarea.value.slice(0, start) + insert + textarea.value.slice(end);
  textarea.focus();
  if (state.editDraft) state.editDraft.contentMd = textarea.value;
  const previewEl = document.querySelector('#cd-live-preview');
  if (previewEl) previewEl.innerHTML = renderMarkdown(textarea.value).html;
}

function syncDraftFromEditorDom() {
  const form = document.querySelector('#cd-edit-form');
  if (!form || !state.editDraft) return;
  const f = form.elements;
  state.editDraft.title = f.title?.value ?? state.editDraft.title;
  state.editDraft.spaceName = f.spaceName?.value ?? state.editDraft.spaceName;
  state.editDraft.parentId = f.parentId?.value ?? state.editDraft.parentId;
  state.editDraft.category = f.category?.value ?? state.editDraft.category;
  state.editDraft.vehicleTag = f.vehicleTag?.value ?? state.editDraft.vehicleTag;
  state.editDraft.tagsText = f.tagsText?.value ?? state.editDraft.tagsText;
  state.editDraft.editScope = f.editScope?.value ?? state.editDraft.editScope;
  state.editDraft.contentMd = f.contentMd?.value ?? state.editDraft.contentMd;
  state.editDraft.summary = f.summary?.value ?? state.editDraft.summary;
}

async function saveActiveDocEdit() {
  if (!state.doc || !state.editDraft) return;
  syncDraftFromEditorDom();
  const d = state.editDraft;
  const columns = d.columns.map((c, idx) => ({
    id: c.id || `col_${idx + 1}`,
    name: (c.name || `字段 ${idx + 1}`).trim(),
    type: c.type || 'text',
    ...(c.type === 'select'
      ? { options: String(c.optionsText || '').split(/[,，]/).map(s => s.trim()).filter(Boolean) }
      : {}),
  }));
  const payload = {
    expectedVersion: state.doc.version,
    title: d.title.trim(),
    spaceName: d.spaceName,
    parentId: d.parentId ? Number(d.parentId) : null,
    category: d.category.trim(),
    vehicleTag: d.vehicleTag.trim(),
    tags: d.tagsText,
    editScope: d.editScope,
    contentMd: d.contentMd,
    summary: d.summary.trim(),
    tableData: { columns, rows: d.rows },
  };
  const { doc } = await api(`/${state.doc.id}`, { method: 'PATCH', data: payload });
  state.doc = doc;
  state.editing = false;
  state.editDraft = null;
  state.remoteNewerVersion = null;
  state.workspaceDirty = true;
  const ws = await ensureWorkspace();
  renderDocDetail(state.doc, ws);
  toast(`已保存发布（v${doc.version}）`);
}

async function ensureWorkspace(signal) {
  const qs = new URLSearchParams();
  if (state.space) qs.set('space', state.space);
  if (state.category) qs.set('category', state.category);
  if (state.docType) qs.set('docType', state.docType);
  if (state.vehicleTag) qs.set('vehicleTag', state.vehicleTag);
  if (state.q) qs.set('q', state.q);
  const ws = await api(qs.toString() ? `?${qs}` : '', { signal });
  if (!signal?.aborted) {
    state.workspace = ws;
    state.workspaceDirty = false;
  }
  return ws;
}

async function render() {
  const seq = ++renderSeq;
  abortCtrl?.abort();
  abortCtrl = new AbortController();
  const { signal } = abortCtrl;
  const r = parseRoute();

  try {
    if (r.view === 'home') {
      stopPresenceLoop();
      state.doc = null;
      state.editing = false;
      state.editDraft = null;
      state.space = r.params.get('space') || '';
      state.category = r.params.get('category') || '';
      state.docType = r.params.get('docType') || '';
      state.vehicleTag = r.params.get('vehicleTag') || '';
      state.q = r.params.get('q') || '';
      const ws = await ensureWorkspace(signal);
      if (seq !== renderSeq || signal.aborted) return;
      renderHome(ws);
      document.title = state.space ? `${state.space} · 协作文档 · gitpolar` : '协作文档 · gitpolar';
      return;
    }

    const [docRes, ws] = await Promise.all([
      api(`/${r.id}`, { signal }),
      state.workspace && !state.workspaceDirty ? Promise.resolve(state.workspace) : api('', { signal }),
    ]);
    if (seq !== renderSeq || signal.aborted) return;
    state.workspace = ws;
    state.workspaceDirty = false;
    if (state.doc?.id !== docRes.doc.id) {
      state.sheetSearch = '';
      state.remoteNewerVersion = null;
      if (!state.editing) state.editDraft = null;
    }
    state.doc = docRes.doc;
    renderDocDetail(state.doc, ws);
    document.title = `${state.doc.title} · 协作文档 · gitpolar`;
    startPresenceLoop(state.doc.id);
  } catch (err) {
    if (err?.name === 'AbortError' || signal.aborted || seq !== renderSeq) return;
    if (err?.status === 401) {
      const ret = enc(location.pathname + location.search + location.hash);
      app.innerHTML = `<div class="cd-empty"><strong>请先登录 gitpolar 访问协作文档</strong><a class="cd-btn primary" href="/login/?returnTo=${ret}">前往登录</a></div>`;
      return;
    }
    app.innerHTML = `<div class="cd-empty"><strong>加载失败</strong><p>${esc(err.message)}</p><a class="cd-btn primary" href="#home">返回协作文档首页</a></div>`;
  }
}

app.addEventListener('click', async ev => {
  const spaceBtn = ev.target.closest('[data-pick-space]');
  if (spaceBtn) {
    state.space = spaceBtn.dataset.pickSpace || '';
    state.category = '';
    go(buildHomeHash());
    return;
  }
  const createBtn = ev.target.closest('[data-open-create]');
  if (createBtn) {
    openCreateModal(createBtn.dataset.openCreate || 'mech_experience');
    return;
  }
  const childBtn = ev.target.closest('[data-create-child]');
  if (childBtn) {
    openCreateModal('mech_experience', childBtn.dataset.createChild);
    return;
  }
  if (ev.target.closest('[data-refresh-home]')) {
    state.workspaceDirty = true;
    render();
    return;
  }
  if (ev.target.closest('[data-reload-doc]') && state.doc) {
    state.editing = false;
    state.editDraft = null;
    state.remoteNewerVersion = null;
    render();
    return;
  }
  if (ev.target.closest('[data-start-edit]') && state.doc?.canEdit) {
    state.editing = true;
    initEditDraft(state.doc);
    renderDocDetail(state.doc, state.workspace);
    return;
  }
  if (ev.target.closest('[data-cancel-edit]') && state.doc) {
    state.editing = false;
    state.editDraft = null;
    renderDocDetail(state.doc, state.workspace);
    return;
  }
  if (ev.target.closest('[data-toggle-split]') && state.doc) {
    syncDraftFromEditorDom();
    state.splitPreview = !state.splitPreview;
    renderDocDetail(state.doc, state.workspace);
    return;
  }
  const mdTool = ev.target.closest('[data-md-tool]');
  if (mdTool) {
    applyMarkdownTool(mdTool.dataset.mdTool);
    return;
  }
  if (ev.target.closest('[data-pick-img]')) {
    document.querySelector('#cd-img-input')?.click();
    return;
  }
  if (ev.target.closest('[data-ed-add-col]') && state.editDraft) {
    syncDraftFromEditorDom();
    const nextId = `col_${Date.now().toString(36)}`;
    state.editDraft.columns.push({ id: nextId, name: `字段 ${state.editDraft.columns.length + 1}`, type: 'text', optionsText: '' });
    if (!state.editDraft.rows.length) {
      state.editDraft.rows.push({ id: `row_${Date.now().toString(36)}`, cells: { [nextId]: '' } });
    }
    renderDocDetail(state.doc, state.workspace);
    return;
  }
  const delColBtn = ev.target.closest('[data-ed-del-col]');
  if (delColBtn && state.editDraft) {
    syncDraftFromEditorDom();
    state.editDraft.columns.splice(Number(delColBtn.dataset.edDelCol), 1);
    renderDocDetail(state.doc, state.workspace);
    return;
  }
  if (ev.target.closest('[data-ed-add-row]') && state.editDraft) {
    syncDraftFromEditorDom();
    const cells = {};
    for (const c of state.editDraft.columns) cells[c.id] = c.type === 'checkbox' ? false : '';
    state.editDraft.rows.push({ id: `row_${Date.now().toString(36)}`, cells });
    toast('已添加一行（保存后可在表格中直接逐格编辑）');
    return;
  }
  if (ev.target.closest('[data-sheet-add-row]') && state.doc) {
    try {
      const { doc } = await api(`/${state.doc.id}/actions`, { method: 'POST', data: { action: 'sheet_add_row' } });
      state.doc = doc;
      renderDocDetail(state.doc, state.workspace);
      toast('已新增一行记录');
    } catch (err) {
      toast(err.message);
    }
    return;
  }
  const delRowBtn = ev.target.closest('[data-sheet-del-row]');
  if (delRowBtn && state.doc) {
    try {
      const { doc } = await api(`/${state.doc.id}/actions`, {
        method: 'POST',
        data: { action: 'sheet_delete_row', rowId: delRowBtn.dataset.sheetDelRow },
      });
      state.doc = doc;
      renderDocDetail(state.doc, state.workspace);
      toast('已删除该行记录');
    } catch (err) {
      toast(err.message);
    }
    return;
  }
  if (ev.target.closest('[data-open-history]') && state.doc) {
    openHistoryModal(state.doc);
    return;
  }
  if (ev.target.closest('[data-export-md]') && state.doc) {
    const d = state.doc;
    let text = `# ${d.title}\n\n> 空间：${d.spaceName}${d.category ? ` · 分类：${d.category}` : ''}${d.vehicleTag ? ` · 适用：${d.vehicleTag}` : ''} · 版本：v${d.version}\n\n`;
    if (d.tableData?.columns?.length) {
      text += `| ${d.tableData.columns.map(c => c.name).join(' | ')} |\n`;
      text += `| ${d.tableData.columns.map(() => '---').join(' | ')} |\n`;
      for (const r of d.tableData.rows || []) {
        text += `| ${d.tableData.columns.map(c => String(r.cells?.[c.id] ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ')} |\n`;
      }
      text += '\n';
    }
    text += d.contentMd || '';
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${d.title.replace(/[\\/:*?"<>|]+/g, '_')}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    return;
  }
  if (ev.target.closest('[data-toggle-pin]') && state.doc) {
    try {
      const { doc } = await api(`/${state.doc.id}`, { method: 'PATCH', data: { pinned: !state.doc.pinned } });
      state.doc = doc;
      state.workspaceDirty = true;
      renderDocDetail(state.doc, state.workspace);
      toast(doc.pinned ? '已置顶该文档' : '已取消置顶');
    } catch (err) {
      toast(err.message);
    }
    return;
  }
  if (ev.target.closest('[data-delete-doc]') && state.doc) {
    if (!confirm(`确认删除协作文档「${state.doc.title}」吗？此操作不可撤销。`)) return;
    try {
      const targetSpace = state.doc.spaceName;
      await api(`/${state.doc.id}`, { method: 'DELETE' });
      state.workspaceDirty = true;
      toast('已删除协作文档');
      go(buildHomeHash({ space: targetSpace }));
    } catch (err) {
      toast(err.message);
    }
    return;
  }
  const delCommentBtn = ev.target.closest('[data-del-comment]');
  if (delCommentBtn && state.doc) {
    try {
      const { doc } = await api(`/${state.doc.id}/actions`, {
        method: 'POST',
        data: { action: 'delete_comment', commentId: Number(delCommentBtn.dataset.delComment) },
      });
      state.doc = doc;
      renderDocDetail(state.doc, state.workspace);
      toast('已删除评论');
    } catch (err) {
      toast(err.message);
    }
    return;
  }
  const tocJump = ev.target.closest('[data-toc-jump]');
  if (tocJump) {
    ev.preventDefault();
    document.getElementById(tocJump.dataset.tocJump)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  const zoomImg = ev.target.closest('[data-zoom-src]');
  if (zoomImg && lightbox) {
    lightbox.innerHTML = `
      <div class="cd-lightbox-bar">
        <span>${esc(zoomImg.dataset.zoomAlt || '图片预览')}</span>
        <button type="button" class="cd-btn compact" data-close-lightbox>${icon('x')}关闭</button>
      </div>
      <img src="${esc(zoomImg.dataset.zoomSrc)}" alt="${esc(zoomImg.dataset.zoomAlt || '')}">`;
    markDialogOpened(lightbox);
  }
});

app.addEventListener('input', ev => {
  const el = ev.target;
  if (el.id === 'cd-md-editor' && state.editDraft) {
    state.editDraft.contentMd = el.value;
    const previewEl = document.querySelector('#cd-live-preview');
    if (previewEl) previewEl.innerHTML = renderMarkdown(el.value).html;
    return;
  }
  if (el.dataset.edColName !== undefined && state.editDraft) {
    state.editDraft.columns[Number(el.dataset.edColName)].name = el.value;
    return;
  }
  if (el.dataset.edColOpts !== undefined && state.editDraft) {
    state.editDraft.columns[Number(el.dataset.edColOpts)].optionsText = el.value;
    return;
  }
  if (el.id === 'cd-sheet-search' && state.doc) {
    state.sheetSearch = el.value;
    renderDocDetail(state.doc, state.workspace);
    const nextInput = document.querySelector('#cd-sheet-search');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(el.value.length, el.value.length);
    }
  }
});

app.addEventListener('change', async ev => {
  const el = ev.target;
  if (el.id === 'cd-type-filter') {
    state.docType = el.value;
    go(buildHomeHash());
    return;
  }
  if (el.id === 'cd-cat-filter') {
    state.category = el.value;
    go(buildHomeHash());
    return;
  }
  if (el.id === 'cd-vehicle-filter') {
    state.vehicleTag = el.value;
    go(buildHomeHash());
    return;
  }
  if (el.id === 'cd-img-input') {
    const chosen = el.files?.[0];
    el.value = '';
    await uploadAndInsertImage(chosen);
    return;
  }
  if (el.dataset.edColType !== undefined && state.editDraft) {
    syncDraftFromEditorDom();
    state.editDraft.columns[Number(el.dataset.edColType)].type = el.value;
    renderDocDetail(state.doc, state.workspace);
    return;
  }
  if (el.dataset.toggleTask !== undefined && state.doc) {
    const idx = Number(el.dataset.toggleTask);
    el.disabled = true;
    try {
      const { doc } = await api(`/${state.doc.id}/actions`, {
        method: 'POST',
        data: { action: 'toggle_checkbox', checkboxIndex: idx, checked: el.checked },
      });
      state.doc = doc;
      renderDocDetail(state.doc, state.workspace);
    } catch (err) {
      toast(err.message);
      el.disabled = false;
    }
    return;
  }
  if ((el.hasAttribute('data-sheet-check') || el.hasAttribute('data-sheet-cell')) && state.doc) {
    const rowId = el.dataset.rowId;
    const colId = el.dataset.colId;
    const value = el.type === 'checkbox' ? el.checked : el.value;
    try {
      const { doc } = await api(`/${state.doc.id}/actions`, {
        method: 'POST',
        data: { action: 'sheet_update_cell', rowId, colId, value },
      });
      state.doc = doc;
    } catch (err) {
      toast(err.message);
    }
  }
});

app.addEventListener('paste', async ev => {
  if (!state.editing || !ev.target.closest('#cd-md-editor')) return;
  const items = Array.from(ev.clipboardData?.items || []);
  const imgItem = items.find(it => it.type.startsWith('image/'));
  if (!imgItem) return;
  ev.preventDefault();
  const file = imgItem.getAsFile();
  if (file) await uploadAndInsertImage(file);
});

app.addEventListener('submit', async ev => {
  const form = ev.target;
  if (form.id === 'cd-search-form') {
    ev.preventDefault();
    state.q = (form.elements.q?.value || '').trim();
    go(buildHomeHash());
    return;
  }
  if (form.id === 'cd-edit-form') {
    ev.preventDefault();
    const btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    try {
      await saveActiveDocEdit();
    } catch (err) {
      toast(err.message);
      if (btn?.isConnected) btn.disabled = false;
    }
    return;
  }
  if (form.id === 'cd-comment-form' && state.doc) {
    ev.preventDefault();
    const val = (form.elements.body?.value || '').trim();
    if (!val) return;
    const btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    try {
      const { doc } = await api(`/${state.doc.id}/actions`, {
        method: 'POST',
        data: { action: 'comment', body: val },
      });
      state.doc = doc;
      renderDocDetail(state.doc, state.workspace);
      toast('已发表评论');
    } catch (err) {
      toast(err.message);
      if (btn?.isConnected) btn.disabled = false;
    }
  }
});

document.addEventListener('keydown', async ev => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's' && state.editing && state.doc) {
    ev.preventDefault();
    try {
      await saveActiveDocEdit();
    } catch (err) {
      toast(err.message);
    }
  }
});

window.addEventListener('hashchange', render);
render();
