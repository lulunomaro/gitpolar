const esc = value => String(value ?? '').replace(/[&<>"']/g,c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
import { categories, folderProcess, itemCategory, knownCategory, supportsTapping } from './categories.js';
import { formatStepDimensions } from '../ui/step-dimensions.js';
import {
  cncChannelLabel, hydrateStepThumbnails, procurementChannelLabel, renderBatchItemsDigest, renderBatchNotesSummary, renderBatchProgressCell,
  renderBatchThumb, renderChannelBadges, renderChannelPicker, renderCncChannelBadges, renderItemProgressCell, renderItemSummaryBlock, renderSpecSpotlight, renderVisualThumb
} from './progress.js';
import { evaluateQuanzhou68Dfm, renderQuanzhouDfmPanel } from './quanzhou-dfm.js';
import { buildInspectorImageEntries, renderInlinePhotoStage, renderSideImageGallery } from './images.js';
import { implicitSubmitGuard } from './disciplines.js';
import { fixScrewGradeTo129, formatScrewConfirmText, inspectScrewGrade, summarizeScrewGrades } from './screw-grade.js';
const states = {draft:'草稿',submitted:'待组长审批',approved:'待采购 / CNC批',rejected:'已退回',machining:'加工中 (CNC)',ordered:'待入库',received:'待入库',stocked:'已入库'};
const day = value => new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date(value));
const today = () => day(Date.now());
const choices = (values,current) => (current&&!values.includes(current)?[current,...values]:values).map(value => '<option' + (value === current ? ' selected' : '') + '>' + esc(value) + '</option>').join('');
const blank = () => ({items:[],warnings:[],selected:new Set(),sourceName:'',title:today() + ' 采购申请',teamId:'',procurementChannel:'',notes:''});

export function createWorkbench(kit) {
  const view = document.querySelector('#view');
  const {api,fetchChecked,icon,money,time,notify} = kit;
  const state = {q:'',state:'',requestKind:'',procurementChannel:'',cncChannel:'',date:'',applicant:'',category:'',mine:false,from:'',to:'',offset:0,mode:'items',selected:new Set(),cache:new Map(),requestId:'',itemId:''};
  let data, stage = blank(), inspectorAbort, inlineViewer, importBusy = false, inspectorPhotos = [], inspectorPhotoIndex = 0;
  const action = (name,label,extra='',primary=false) => '<button type="button" class="btn' + (primary ? ' primary' : '') + '" data-pc="' + name + '" ' + extra + '>' + label + '</button>';
  const exportBlob = (blob,name) => { const a = document.createElement('a'),url = URL.createObjectURL(blob); a.href=url;a.download=name;a.click();setTimeout(() => URL.revokeObjectURL(url),1000); };
  function dispose() { inspectorAbort?.abort();inlineViewer?.dispose();inlineViewer=null; }
  function parameters() {
    const params = new URLSearchParams();
    for (const key of ['q','state','requestKind','procurementChannel','cncChannel','date','applicant','category','from','to']) if (state[key]) params.set(key,state[key]);
    if (state.mine) params.set('mine','1');
    return params;
  }
  function rememberView() { const p=parameters();if(state.mode!=='items')p.set('mode',state.mode);history.replaceState(null,'','#requests' + (p.size?'?'+p:'')); }
  function resetSelection() { state.selected.clear();state.cache.clear();state.offset=0; }
  function tree() {
    const dates = new Map();
    for (const row of data.tree) { if(!dates.has(row.date))dates.set(row.date,[]);dates.get(row.date).push(row); }
    return '<aside class="pc-sidebar panel"><div class="pc-sidebar-title">' + icon('clock') + '<b>按日期与提交人</b></div>' +
      '<button class="pc-tree-row' + (!state.date&&!state.applicant?' active':'') + '" data-pc="date" data-date="">' + icon('list') + '<span>全部申请</span><span class="counter">' + data.tree.reduce((n,r)=>n+r.requestCount,0) + '</span></button>' +
      [...dates].map(([date,people],index) => '<details class="pc-date"' + (state.date===date || (!state.date&&index<3)?' open':'') + '><summary><span>' + esc(date===today()?'今天 · '+date:date) + '</span><span class="counter">' + people.reduce((n,r)=>n+r.itemCount,0) + '</span></summary><button class="pc-tree-row pc-tree-child' + (state.date===date&&!state.applicant?' active':'') + '" data-pc="date" data-date="'+date+'">本日全部提交</button>' + people.map(person => '<button class="pc-tree-row pc-tree-child' + (state.date===date&&state.applicant===String(person.applicantId)?' active':'') + '" data-pc="date" data-date="'+date+'" data-person="'+person.applicantId+'"><span class="pc-person">'+esc(person.applicantName.slice(0,1))+'</span><span>'+esc(person.applicantName)+'</span><span class="counter">'+person.itemCount+'</span></button>').join('') + '</details>').join('') + '</aside>';
  }
  function filters() {
    const people=[...new Map(data.tree.map(row=>[row.applicantId,row.applicantName])).entries()];
    const cncChannelSelect = state.requestKind === 'cnc'
      ? '<select name="cncChannel" aria-label="CNC 加工方式"><option value="">全部 CNC 加工方式</option><option value="quanzhou"'+(state.cncChannel==='quanzhou'?' selected':'')+'>发铨洲（优先6.8活动）</option><option value="inhouse"'+(state.cncChannel==='inhouse'?' selected':'')+'>找李然加工（队内）</option></select>'
      : '';
    return '<form id="pc-filter" class="pc-filter"><label class="search-box">'+icon('search')+'<input name="q" type="search" placeholder="搜索物料、CNC零件、规格、发票号、单件备注、运单号、取件码或入库人…" aria-label="搜索采购明细" value="'+esc(state.q)+'"></label><div class="pc-filter-row"><select name="requestKind" aria-label="申请类型"><option value="">全部类型</option><option value="procurement"'+(state.requestKind==='procurement'?' selected':'')+'>普通采购</option><option value="cnc"'+(state.requestKind==='cnc'?' selected':'')+'>CNC 加工</option></select>'+(state.requestKind === 'cnc' ? cncChannelSelect : '<select name="procurementChannel" aria-label="采购分支"><option value="">全部采购分支</option><option value="agency"'+(state.procurementChannel==='agency'?' selected':'')+'>走公司代理</option><option value="public_account"'+(state.procurementChannel==='public_account'?' selected':'')+'>走公账</option><option value="invoice_pending"'+(state.procurementChannel==='invoice_pending'?' selected':'')+'>公账 · 待补发票</option><option value="invoice_uploaded"'+(state.procurementChannel==='invoice_uploaded'?' selected':'')+'>公账 · 已传发票</option></select>')+'<select name="applicant" aria-label="提交人"><option value="">全部提交人</option>'+people.map(([id,name])=>'<option value="'+id+'"'+(String(id)===state.applicant?' selected':'')+'>'+esc(name)+'</option>').join('')+'</select><select name="state" aria-label="申请状态"><option value="">全部状态</option>'+Object.entries(states).map(([id,label])=>'<option value="'+id+'"'+(id===state.state?' selected':'')+'>'+label+'</option>').join('')+'</select><label class="check-row"><input type="checkbox" name="mine"'+(state.mine?' checked':'')+'>仅我的</label><button class="btn" type="submit">筛选</button>'+action('reset','清除')+'</div><details class="pc-date-range"><summary>日期范围'+(state.from||state.to?' · '+esc(state.from)+' ～ '+esc(state.to):'')+'</summary><div class="pc-filter-row"><input type="date" name="from" value="'+esc(state.from)+'" aria-label="开始日期"><span>至</span><input type="date" name="to" value="'+esc(state.to)+'" aria-label="结束日期"><button class="btn">应用</button></div></details></form>';
  }
  const miniBadge = (text, color = '') => `<span class="badge ${color}">${esc(text)}</span>`;
  function itemRows() {
    return '<div class="table-wrap pc-table"><table><thead><tr><th><input type="checkbox" data-pc-select-all aria-label="全选本页"></th><th>截图与物料规格</th><th>单件备注</th><th>数量</th><th>提交人 / 批次</th><th>进度追踪 / 入库情况</th></tr></thead><tbody>' + data.items.map(item => {
      const isCnc = item.requestKind === 'cnc';
      const thumb = renderVisualThumb(item, { esc });
      const titleHtml = (isCnc ? renderCncChannelBadges(item, { esc, includeDfmSummary: false }) : renderChannelBadges(item, { esc })) + `<span class="pc-item-name">${esc(item.name)}</span>`;
      const summary = renderItemSummaryBlock(item, {
        esc,
        badge: miniBadge,
        titleHtml,
        stepDownloadUrl: item.fileId ? kit.fileUrl(item.fileId) : '',
        dwgDownloadUrl: item.drawingFileId ? kit.fileUrl(item.drawingFileId) : '',
      });
      const returned = Boolean(item.returnReason || item.quoteState === 'returned');
      const noteCellHtml = [
        item.note ? '<div class="pc-note-text" title="' + esc(item.note) + '">' + esc(item.note) + '</div>' : '',
        item.requestNotes ? '<div class="pc-note-req-sub" title="申请备注：' + esc(item.requestNotes) + '">申请备注：' + esc(item.requestNotes) + '</div>' : '',
      ].filter(Boolean).join('') || '<span class="muted">—</span>';
      return '<tr class="pc-clickable-row' + (state.itemId === item.id ? ' pc-current' : '') + (returned ? ' pc-row-returned' : '') + '" data-pc-row-inspect="' + esc(item.id) + '" tabindex="0">' +
        '<td class="pc-check-cell"><input type="checkbox" data-pc-select="' + esc(item.id) + '" aria-label="选择 ' + esc(item.name) + '"' + (state.selected.has(item.id) ? ' checked' : '') + '></td>' +
        '<td><div class="pc-visual-cell">' + thumb + summary + '</div></td>' +
        '<td class="pc-note-cell">' + noteCellHtml + '</td>' +
        '<td class="num"><strong>' + item.quantity + ' ' + esc(item.unit) + '</strong><div class="pc-cell-sub">' + (item.unitPriceCents ? money(item.unitPriceCents) : isCnc ? 'CNC 加工' : '待核价') + '</div></td>' +
        '<td><b class="pc-person-name">' + esc(item.applicantName) + '</b><div class="pc-cell-sub">' + esc(day(item.createdAt)) + ' · ' + esc(item.teamName) + '</div><a class="pc-cell-link" href="#request/' + esc(item.requestId) + '">' + esc(item.requestTitle) + '</a></td>' +
        '<td>' + renderItemProgressCell(item, null, { esc }) + (isCnc ? '' : kit.quoteUI.status(item, kit.canQuote())) + '</td></tr>';
    }).join('') + '</tbody></table></div>';
  }
  function requestRows() {
    return '<div class="table-wrap pc-table"><table><thead><tr><th>批次截图与包含物料</th><th>单件备注 / 申请备注</th><th>提交人 / 车组</th><th>提交日期</th><th>明细数</th><th>整批进度追踪 / 入库情况</th></tr></thead><tbody>' + data.requests.map(row => {
      const isCnc = row.requestKind === 'cnc';
      return '<tr class="pc-clickable-row' + (state.requestId === row.id ? ' pc-current' : '') + '" data-pc-req-inspect="' + esc(row.id) + '" tabindex="0"><td><div class="pc-visual-cell">' + renderBatchThumb(row, { esc }) + '<div class="pc-item-rich"><div class="pc-item-head">' + (isCnc ? renderCncChannelBadges(row, { esc }) : renderChannelBadges(row, { esc })) + '<span class="pc-item-name">' + esc(row.title) + '</span><a class="btn compact pc-open-req" href="#request/' + esc(row.id) + '">进入详情 ›</a></div>' + renderBatchItemsDigest(row, { esc }) + '</div></div></td>' +
      '<td class="pc-note-cell">' + (renderBatchNotesSummary(row, { esc }) || '<span class="muted">—</span>') + '</td>' +
      '<td><b class="pc-person-name">' + esc(row.applicantName) + '</b><div class="pc-cell-sub">' + esc(row.teamName) + '</div></td>' +
      '<td class="num">' + esc(day(row.createdAt)) + '</td>' +
      '<td class="num"><strong>' + row.itemCount + ' 项</strong><div class="pc-cell-sub">' + (row.totalCents ? money(row.totalCents) : isCnc ? 'CNC 加工' : '待核价') + '</div></td>' +
      '<td>' + renderBatchProgressCell(row, { esc }) + '</td></tr>';
    }).join('') + '</tbody></table></div>';
  }
  function selectionBar() {
    return '<div class="pc-selection" id="pc-selection"'+(state.selected.size?'':' hidden')+'><span>已选择 <b>'+state.selected.size+'</b> 项</span>'+action('export',icon('file')+'导出所选与 BOM','',false)+(kit.canQuote()?action('quote',icon('upload')+'送到铨洲报价'):'')+action('approve',icon('check')+'批量审核')+action('clear-selection','取消选择')+(data.total>data.items.length&&data.total<=1000?action('select-matching','选择当前筛选全部 '+data.total+' 项'):'')+'</div>';
  }
  async function requestsPage(signal) {
    const url = new URLSearchParams(location.hash.split('?')[1]||'');
    if(url.size){for(const key of ['q','state','requestKind','procurementChannel','cncChannel','date','applicant','category','from','to'])state[key]=url.get(key)||'';state.mine=url.get('mine')==='1';state.mode=url.get('mode')==='requests'?'requests':'items';}
    const p=parameters();p.set('limit','100');p.set('offset',state.offset);
    data=await api('/workbench?'+p,{signal});if(signal.aborted)return;
    for(const item of data.items)state.cache.set(item.id,item);
    const visibleCounts = new Map(data.categories.map(row => [row.name,row.count]));
    const categoryFilters = action('category','全部类别','data-category="" aria-pressed="'+!state.category+'"') +
      categories.map(name => action('category',esc(name)+' <span class="counter">'+(visibleCounts.get(name)||0)+'</span>',
        `data-category="${esc(name)}" aria-pressed="${state.category===name}"`)).join('');
    const modes = action('mode-items','物料明细',`aria-pressed="${state.mode==='items'}"`) +
      action('mode-requests','申请批次',`aria-pressed="${state.mode==='requests'}"`);
    const pager = '<div class="pc-pager"><span>'+data.total+' 项 · 本页 '+data.items.length+' 项</span><div class="buttons">'+
      action('prev','上一页',state.offset?'':'disabled')+action('next','下一页',state.offset+data.limit<data.total?'':'disabled')+'</div></div>';
    const empty = data.tree.length ? '<h2>没有符合条件的物料</h2>'+action('reset','清除筛选') :
      '<h2>还没有采购申请</h2>';
    const m = kit.meta();
    kit.setTrashCount?.(data.trashCount);
    view.innerHTML = `<div class="heading pc-heading"><div><h1>采购工作台</h1></div><div class="actions">
      <a class="btn" href="#import">${icon('upload')}批量导入 BOM</a>
      ${m?.cainiaoManager ? `<a class="btn" href="#permissions">${icon('truck')}菜鸟驿站同步</a>` : ''}
      ${m?.canViewReports ? `<a class="btn" href="#reports">${icon('file')}采购汇总 / 导出表格</a>` : ''}
      ${m?.canSeeInventory ? `<a class="btn" href="#inventory">${icon('stock')}库存查询</a>` : ''}
      ${action('refresh',icon('refresh')+'刷新')}</div></div>
      <div class="pc-workbench">${tree()}<section class="panel pc-center">
      <div class="pc-center-heading"><strong>${esc(state.date || '全部申请')} <span class="counter">${data.requests.length}</span></strong>
      <div class="pc-view-switch">${modes}</div></div>${filters()}<div class="pc-categories">${categoryFilters}</div>
      ${(state.mode==='items' ? data.total : data.requests.length) ? (state.mode==='items' ? itemRows()+pager+selectionBar() : requestRows()) : '<div class="empty">'+icon('list')+empty+'</div>'}
      </section><aside class="pc-inspector panel" id="pc-inspector" hidden></aside></div>`;
    hydrateStepThumbnails(view, { fetchChecked, viewerFactory: kit.viewerFactory, fileUrl: kit.fileUrl });
    if (state.mode === 'items') {
      if (state.itemId && !data.items.some(it => it.id === state.itemId)) { state.requestId = ''; state.itemId = ''; }
      if (!data.items.length) { state.requestId = ''; state.itemId = ''; kit.setRequest(null); }
    } else {
      if (state.requestId && !data.requests.some(r => r.id === state.requestId)) { state.requestId = ''; state.itemId = ''; }
      if (!data.requests.length) { state.requestId = ''; state.itemId = ''; kit.setRequest(null); }
    }
    if (!state.requestId && window.innerWidth > 900) {
      if (state.mode === 'items' && data.items.length) {
        const first = data.items.find(it => it.fileId || it.images?.length || it.requestImages?.length) || data.items[0];
        state.requestId = first.requestId;
        state.itemId = first.id;
      } else if (state.mode === 'requests' && data.requests.length) {
        state.requestId = data.requests[0].id;
        state.itemId = '';
      }
    }
    if(state.requestId){try{await inspect(state.requestId,state.itemId,signal);}catch(error){if(error?.name!=='AbortError')notify(error.message,true);}}
  }
  async function inlinePreview(item,host,parentReq=null) {
    inlineViewer?.dispose();inlineViewer=null;
    if(!item.fileId){
      const entries = buildInspectorImageEntries({ item, parentReq, fileUrl: kit.fileUrl });
      inspectorPhotos = entries;
      inspectorPhotoIndex = 0;
      if (entries.length) {
        host.innerHTML = renderInlinePhotoStage(entries, 0, { esc, icon, targetAttr: 'data-pc-img' });
      } else {
        host.innerHTML='<div class="pc-preview-message">'+renderVisualThumb(item,{esc,parentReq})+'<span>'+(item.drawingFileId?'已附 DWG 二维图纸':'暂无预览图')+'</span></div>';
      }
      return;
    }
    const current=inspectorAbort;
    host.innerHTML='<div class="pc-inline-canvas"></div><div class="pc-preview-loading" role="status">正在读取 STEP…</div>';
    const caption=host.querySelector('.pc-preview-loading');
    let viewer = null;
    try {
      const [response,factory]=await Promise.all([fetchChecked(kit.fileUrl(item.fileId),{signal:current.signal}),kit.viewerFactory()]);
      const bytes=await response.arrayBuffer();if(current!==inspectorAbort||current.signal.aborted)return;
      viewer=inlineViewer=factory.create(host.querySelector('.pc-inline-canvas'),{});
      const marks=kit.itemHoleMarks(item);const info=await viewer.load(bytes,{findHoles:true,analyzeDfm:true});if(current!==inspectorAbort||current.signal.aborted){viewer.dispose();if(inlineViewer===viewer)inlineViewer=null;return;}
      viewer.setAnnotations(marks);
      caption.className='viewer-meta';
      caption.textContent=formatStepDimensions(info.dimensions);
      const dfmHost = document.querySelector('#pc-inspector-dfm-slot');
      if (dfmHost && !item.meta?.quanzhouDfm && info.dfmGeometry && (parentReq?.requestKind === 'cnc' || itemCategory(item) === 'CNC')) {
        const liveDfm = evaluateQuanzhou68Dfm({
          geometry: info.dfmGeometry,
          fileSizeBytes: info.fileSizeBytes || bytes.byteLength,
          fileName: item.fileName || item.name || '',
          material: item.material || '',
          surface: item.meta?.surface || '',
          threads: item.threads || [],
          quantity: item.quantity || 1,
        });
        dfmHost.innerHTML = renderQuanzhouDfmPanel(liveDfm, { esc, icon, cncChannel: parentReq?.cncChannel || '', compact: true });
      }
    }catch(error){
      if (viewer) { viewer.dispose(); if (inlineViewer === viewer) inlineViewer = null; }
      if(error?.name!=='AbortError'&&current===inspectorAbort)host.innerHTML='<div class="pc-preview-message">'+esc(error.message)+'</div>';
    }
  }
  async function renderInspector(row, itemId, { preserveShell = false } = {}) {
    const host=document.querySelector('#pc-inspector');if(!host)return;
    const item=(itemId && row.items.find(it=>it.id===itemId))||row.items.find(it=>it.fileId || it.images?.length)||row.items.find(it=>it.note)||row.items[0];
    if(!item)return;
    kit.setRequest(row);state.requestId=row.id;state.itemId=item.id;
    host.hidden=false;host.inert=false;
    const entries = buildInspectorImageEntries({ item, parentReq: row, fileUrl: kit.fileUrl });
    inspectorPhotos = entries;
    inspectorPhotoIndex = 0;
    const itemReceipt = row.itemReceipts?.[item.id];
    const receiptPairs = itemReceipt
      ? '<dt>入库人</dt><dd>'+esc(itemReceipt.receivedBy||'—')+'</dd><dt>入库时间</dt><dd>'+esc(time(itemReceipt.receivedAt))+'</dd>'+(itemReceipt.stockLocation?'<dt>入库库位</dt><dd>'+esc(itemReceipt.stockLocation)+'</dd>':'')
      : '';
    const companionGallery = item.fileId && entries.length
      ? renderSideImageGallery(entries, { esc, icon, title: '上传图片 / 附图', zoomAttr: 'data-pc-img-zoom' })
      : '';
    const headingTitle = item.fileId ? '右侧 3D 预览与详情' : entries.length ? '右侧图片预览与详情' : '右侧预览与详情';
    const headingIcon = item.fileId ? 'cube' : entries.length ? 'image' : 'part';
    const canReturnItem = Boolean(kit.canReturnSingleItem?.(item, row));
    const itemDetailBtn = '<button type="button" class="btn compact' + (canReturnItem ? ' primary' : '') + '" data-pc="open-item-detail">' + icon('part') + (canReturnItem ? '单件详情 / 单独退回' : '查看单件完整详情') + '</button>';
    const noteCallout = item.note
      ? '<div class="pc-note-callout"><strong>' + icon('alert') + '单件备注</strong><p class="preserve">' + esc(item.note) + '</p></div>'
      : '';
    const reqNoteCallout = row.notes
      ? '<div class="pc-note-callout pc-note-request"><strong>' + icon('file') + '整单申请备注</strong><p class="preserve">' + esc(row.notes) + '</p></div>'
      : '';
    const specSpotlight = renderSpecSpotlight(item, { esc, icon, parentReq: row, compact: true, copyable: true });
    const dfmBox = '<div id="pc-inspector-dfm-slot">' + (item.meta?.quanzhouDfm
      ? renderQuanzhouDfmPanel(item.meta.quanzhouDfm, { esc, icon, cncChannel: row.cncChannel || '', compact: true })
      : '') + '</div>';
    const isCnc = row.requestKind === 'cnc';
    const branchText = isCnc ? (cncChannelLabel(row.cncChannel) || '未区分（旧单）') : (procurementChannelLabel(row.procurementChannel) || '未区分（旧单）');
    const invoicePair = !isCnc && row.procurementChannel === 'public_account'
      ? '<dt>公账发票</dt><dd>' + (Number(row.invoiceCount || 0) > 0
          ? miniBadge(`已传 ${row.invoiceCount} 份`, 'green')
          : ['approved', 'ordered', 'received', 'stocked'].includes(row.state)
            ? miniBadge('待补发票', 'red')
            : miniBadge('审批后上传')) + '</dd>'
      : '';
    const itemSlotHtml = '<h2>'+esc(item.name)+'</h2><div id="pc-inline-preview" class="pc-inline-preview"></div><div class="buttons">' + itemDetailBtn + (item.fileId?action('preview',icon('cube')+'放大 3D 预览')+action('fit',icon('fit')+'适应窗口')+'<a class="btn compact" download href="'+kit.fileUrl(item.fileId)+'">下载 STEP</a>':'')+(item.drawingFileId?'<a class="btn compact" download href="'+kit.fileUrl(item.drawingFileId)+'">下载 DWG</a>':'')+(item.archiveFileId?'<a class="btn compact" download href="'+kit.fileUrl(item.archiveFileId)+'">Gerber (.zip)</a>':'')+(item.url?'<a class="btn compact" target="_blank" rel="noopener noreferrer" href="'+esc(item.url)+'">商品链接</a>':'')+'</div>'+specSpotlight+dfmBox+noteCallout+reqNoteCallout+companionGallery+renderItemProgressCell(item,row,{esc})+'<dl class="data-pairs">'+(isCnc?'<dt>CNC 加工方式</dt><dd>'+esc(branchText)+'</dd>':'<dt>采购分支</dt><dd>'+esc(branchText)+'</dd>')+invoicePair+'<dt>数量</dt><dd><strong>'+item.quantity+' '+esc(item.unit)+'</strong></dd><dt>采购类别</dt><dd>'+esc(itemCategory(item))+'</dd>'+(item.vendor?'<dt>厂商/渠道</dt><dd>'+esc(item.vendor)+'</dd>':'')+'<dt>材料</dt><dd>'+esc(item.material||'—')+'</dd>'+(isCnc?'':'<dt>预算单价</dt><dd>'+money(item.unitPriceCents)+'</dd>')+'<dt>提交人</dt><dd>'+esc(row.applicantName)+'</dd><dt>日期</dt><dd>'+esc(time(row.createdAt))+'</dd><dt>所属批次</dt><dd>'+esc(row.title)+'</dd>'+receiptPairs+'</dl>'+(isCnc?'':kit.quoteUI.status(item,kit.canQuote()));

    const headingBadges = (isCnc ? renderCncChannelBadges(row, { esc }) : renderChannelBadges(row, { esc, includeInvoiceStatus: false })) + kit.stateBadge(row);
    const existingSlot = preserveShell ? host.querySelector('#pc-inspector-item-slot') : null;
    if (existingSlot && host.dataset.requestId === row.id) {
      const heading = host.querySelector('.pc-inspector-heading');
      if (heading) heading.innerHTML = '<span>'+icon(headingIcon)+' '+headingTitle+'</span><div class="buttons">'+headingBadges+'</div>';
      for (const btn of host.querySelectorAll('.pc-inspector-item-btn')) {
        const active = btn.dataset.itemId === item.id;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
      existingSlot.innerHTML = itemSlotHtml;
    } else {
      const visibleItems = (state.mode === 'items' && state.category)
        ? row.items.filter(it => itemCategory(it) === state.category)
        : row.items;
      const switcherItems = visibleItems.some(it => it.id === item.id) ? visibleItems : row.items;
      const itemSwitcher = switcherItems.length > 1
        ? '<div class="pc-inspector-items" role="group" aria-label="本批物料切换">' + switcherItems.map((it, idx) => {
            const active = it.id === item.id;
            const noteStr = String(it.note || '').trim();
            const tip = noteStr ? `${it.name}\n单件备注：${noteStr}` : it.name;
            return '<button type="button" class="pc-inspector-item-btn' + (active ? ' active' : '') + (noteStr ? ' has-note' : '') + '" data-pc="inspect-item" data-item-id="' + esc(it.id) + '" aria-pressed="' + active + '" title="' + esc(tip) + '"><span>' + (idx + 1) + '. ' + esc(it.name) + '</span>' + (noteStr ? '<span class="pc-digest-note-dot">注</span>' : '') + '</button>';
          }).join('') + '</div>'
        : '';
      const canGoWarehouse = isCnc ? row.state === 'received' : ['ordered','received'].includes(row.state);
      const warehouseLink = canGoWarehouse ? '<a class="btn primary pc-full-request" href="/warehouse/#pending">'+icon('stock')+'去入库管理拍照入库</a>' : row.state==='stocked' ? '<a class="btn pc-full-request" href="/warehouse/#received">'+icon('stock')+'查看入库凭证照片</a>' : '';
      const invoiceLink = !isCnc && row.procurementChannel === 'public_account' && ['approved', 'ordered', 'received', 'stocked'].includes(row.state)
        ? '<a class="btn pc-full-request' + (Number(row.invoiceCount || 0) === 0 ? ' primary' : '') + '" href="#request/' + row.id + '">' + icon('file') + (Number(row.invoiceCount || 0) > 0 ? `查看 / 补充公账发票（已传 ${row.invoiceCount} 份）` : '去申请单上传公账发票') + '</a>'
        : '';
      const manageButtons = [
        kit.mayEdit?.(row) ? '<button type="button" class="btn compact primary" data-do="edit-request">' + icon('file') + '编辑申请</button>' : '',
        kit.canWithdrawRow?.(row) ? '<button type="button" class="btn compact primary" data-do="withdraw-request">' + icon('back') + '撤回并修改</button>' : '',
        ...(kit.canTrashRow?.(row) ? [
          '<button type="button" class="btn compact" data-do="supersede-request">' + icon('refresh') + '修改重提（顶掉此单）</button>',
          '<button type="button" class="btn compact danger" data-do="trash-request">' + icon('trash') + '撤销进回收站</button>',
        ] : []),
      ].filter(Boolean);
      const trashControls = manageButtons.length ? '<div class="buttons pc-inspector-manage">' + manageButtons.join('') + '</div>' : '';
      const rejectNotesBox = kit.renderRejectionNotesPanel?.(row) || '';
      host.dataset.requestId = row.id;
      host.innerHTML='<div class="pc-inspector-heading"><span>'+icon(headingIcon)+' '+headingTitle+'</span><div class="buttons">'+headingBadges+'</div></div><div class="pc-inspector-body">'+itemSwitcher+'<div id="pc-inspector-item-slot">'+itemSlotHtml+'</div><div id="pc-inspector-req-footer"><a class="btn pc-full-request" href="#request/'+row.id+'">查看完整申请 · '+row.items.length+' 项</a>'+invoiceLink+warehouseLink+trashControls+rejectNotesBox+kit.actionForm(kit.actionsFor(row),row)+'</div></div>';
    }
    for(const tr of view.querySelectorAll('tr.pc-current'))tr.classList.remove('pc-current');
    view.querySelector('tr[data-pc-row-inspect="'+CSS.escape(item.id)+'"]')?.classList.add('pc-current');
    view.querySelector('tr[data-pc-req-inspect="'+CSS.escape(row.id)+'"]')?.classList.add('pc-current');
    const preview = document.querySelector('#pc-inline-preview');
    await inlinePreview(item,preview,row);
  }
  async function inspect(requestId,itemId,signal) {
    const existingHost=document.querySelector('#pc-inspector');
    if (!signal && kit.request()?.id === requestId && existingHost?.dataset.requestId === requestId && existingHost.querySelector('#pc-inspector-item-slot')) {
      dispose();inspectorAbort=new AbortController();
      return renderInspector(kit.request(), itemId, { preserveShell: true });
    }
    dispose();inspectorAbort=new AbortController();const own=inspectorAbort;
    if(existingHost)existingHost.inert=true;
    let result;
    try {
      result=await api('/requests/'+encodeURIComponent(requestId),{signal:signal?AbortSignal.any([signal,own.signal]):own.signal});
    } catch (error) {
      if (own !== inspectorAbort || own.signal.aborted) return;
      if (error?.status === 404) {
        kit.setRequest(null);
        state.requestId = ''; state.itemId = '';
        if (existingHost) {
          existingHost.inert = false;
          existingHost.innerHTML = '<div class="pc-inspector-heading"><span>右侧预览与详情</span></div><div class="pc-inspector-body"><div class="pc-preview-message">该采购单已移入回收站或不可访问，正在刷新列表…</div></div>';
        }
        notify('该采购单已移入回收站或已更新，已为你刷新工作台。');
        kit.render().catch(() => {});
        return;
      }
      if (existingHost) existingHost.inert = false;
      throw error;
    }
    if(own!==inspectorAbort||own.signal.aborted)return;
    await renderInspector(result.request, itemId, { preserveShell: false });
  }
  let draftUser = null;
  const isPart = item => Boolean(item.fileId) && (item.category ? item.category !== '标准件' : item.kind === 'machining');
  const needsTapping = item => isPart(item) && supportsTapping(item);
  const reviewed = item => item._reviewFileId === item.fileId;
  const pendingParts = () => stage.items.filter(item => needsTapping(item) && !reviewed(item));
  const draftKey = () => 'gitpolar.batch-review.v1.' + draftUser;
  function restoreStage() {
    const id = kit.meta()?.user?.id;
    if (id == null || id === draftUser) return;
    draftUser = id;
    stage = blank();
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey()));
      if (Array.isArray(saved?.items)) Object.assign(stage, saved, {selected:new Set()});
    } catch { /* An unavailable tab store does not prevent in-memory editing. */ }
  }
  function storeStage() {
    if (draftUser == null) return false;
    try {
      if (stage.items.length) {
        const {selected, ...saved} = stage;
        sessionStorage.setItem(draftKey(), JSON.stringify(saved));
      } else sessionStorage.removeItem(draftKey());
      return true;
    } catch { return false; }
  }
  window.addEventListener('pagehide', storeStage);
  function stageItem(key) {
    restoreStage();
    return stage.items.find(item => item._key === key && isPart(item));
  }
  function reopenReview(key) {
    const item = stageItem(key);
    if (item && reviewed(item)) { delete item._reviewFileId; storeStage(); }
  }
  function reviewPosition(key) {
    const parts = stage.items.filter(needsTapping), index = parts.findIndex(item => item._key === key);
    if (index < 0) {
      const other = parts.find(item => !reviewed(item));
      return {index:0, total:parts.length, next:other?._key};
    }
    const other = [...parts.slice(index+1), ...parts.slice(0,index)].find(item => !reviewed(item));
    return {index:index+1, total:parts.length, next:other?._key};
  }
  function saveReview(key, line, next) {
    const item = stageItem(key);
    if (!item) throw Error('待提交清单中找不到此零件。');
    Object.assign(item, line, {_reviewFileId:line.fileId});
    storeStage();
    const nextKey = next && reviewPosition(key).next;
    kit.go(nextKey ? '#batch-part/' + encodeURIComponent(nextKey) : '#import');
  }
  function stageRowDiagnostics(item) {
    const missing = {
      name: !String(item.name || '').trim(),
      unit: !String(item.unit || '').trim(),
      quantity: !Number.isInteger(Number(item.quantity)) || Number(item.quantity) < 1,
      file: item.kind === 'machining' && !item.fileId && !item.drawingFileId,
      tapping: needsTapping(item) && !reviewed(item),
      material: isPart(item) && !String(item.material || '').trim(),
    };
    const reasons = [];
    if (missing.name) reasons.push('缺少名称');
    if (missing.unit) reasons.push('缺少单位');
    if (missing.quantity) reasons.push('数量须为正整数');
    if (missing.file) reasons.push('缺少 STEP / DWG');
    if (missing.tapping) reasons.push('未确认攻丝');
    if (missing.material) reasons.push('未填加工材料');
    return { missing, reasons, blocked: reasons.length > 0 };
  }
  function stageIssues(item) {
    const { missing } = stageRowDiagnostics(item);
    if (missing.name) return '请输入名称';
    if (missing.unit) return '请填写单位';
    if (missing.quantity) return '数量须为正整数';
    if (missing.file) return '缺少 STEP / DWG';
    if (missing.material) return '请填写加工材料';
    return '';
  }
  function partLink(item) {
    if (!isPart(item)) return '';
    if (!supportsTapping(item)) {
      return '<span class="pc-review-pill is-exempt" title="只有 CNC 加工件可以攻丝">' + esc(itemCategory(item)) + '不可攻丝 · 无需标注</span>';
    }
    const count = (item.threads?.length || 0) + (item.plainHoles?.length || 0);
    if (!reviewed(item)) {
      return '<a class="pc-review-pill is-pending" href="#batch-part/' + encodeURIComponent(item._key) + '">' + icon('alert') + '待确认攻丝 · 去标注</a>';
    }
    const label = count ? '已标 ' + count + ' 处 · 修改' : '无需攻丝 · 修改';
    return '<a class="pc-review-pill is-done" href="#batch-part/' + encodeURIComponent(item._key) + '">' + icon('check') + label + '</a>';
  }
  function collectBatchBlockers(form) {
    const blockers = [];
    if (!stage.items.length) return blockers;
    const unreviewed = pendingParts();
    if (unreviewed.length) {
      blockers.push({
        id: 'tapping',
        label: 'CNC 攻丝未确认：还有 ' + unreviewed.length + ' 件 CNC 零件待标孔或确认无需攻丝',
        action: 'stage-review',
      });
    }
    const missingMatIdx = stage.items.findIndex(it => stageRowDiagnostics(it).missing.material);
    if (missingMatIdx >= 0) {
      const cnt = stage.items.filter(it => stageRowDiagnostics(it).missing.material).length;
      blockers.push({
        id: 'material',
        label: '缺少加工材料：还有 ' + cnt + ' 件加工件未填写材料',
        focusSelector: 'input[data-pc-stage-field="material"][data-index="' + missingMatIdx + '"]',
      });
    }
    const missingBasicIdx = stage.items.findIndex(it => {
      const m = stageRowDiagnostics(it).missing;
      return m.name || m.unit || m.quantity || m.file;
    });
    if (missingBasicIdx >= 0) {
      const m = stageRowDiagnostics(stage.items[missingBasicIdx]).missing;
      const cnt = stage.items.filter(it => { const d = stageRowDiagnostics(it).missing; return d.name || d.unit || d.quantity || d.file; }).length;
      const fieldName = m.name ? 'name' : m.quantity ? 'quantity' : m.unit ? 'unit' : 'name';
      blockers.push({
        id: 'basic',
        label: '明细未填完整：还有 ' + cnt + ' 行缺少名称/数量/单位/图纸',
        focusSelector: '[data-pc-stage-field="' + fieldName + '"][data-index="' + missingBasicIdx + '"]',
      });
    }
    const titleInput = form?.elements?.namedItem('title');
    const teamSelect = form?.elements?.namedItem('teamId');
    const titleVal = (titleInput ? titleInput.value : stage.title || '').trim();
    const teamVal = (teamSelect ? teamSelect.value : stage.teamId || '').trim();
    const checkedChannel = form?.querySelector('input[name="procurementChannel"]:checked')?.value || stage.procurementChannel || '';
    if (!titleVal) {
      blockers.push({
        id: 'title',
        label: '未填写日期批次标题',
        focusSelector: '#pc-batch-form [name="title"]',
      });
    }
    if (!teamVal) {
      blockers.push({
        id: 'teamId',
        label: '未选择所属车组',
        focusSelector: '#pc-batch-form [name="teamId"]',
      });
    }
    if (!['agency', 'public_account'].includes(checkedChannel)) {
      blockers.push({
        id: 'channel',
        label: '未选择采购分支（走公司代理 / 走公账）',
        focusSelector: '#pc-batch-form .pc-channel-picker',
      });
    }
    return blockers;
  }
  function updateReviewActions() {
    const form = document.querySelector('#pc-batch-form');
    if (!form) return;
    const total = stage.items.filter(needsTapping).length, remaining = pendingParts().length;
    const start = form.querySelector('[data-pc="stage-review"]'), approve = form.querySelector('[value="submit"]');
    const save = form.querySelector('[value="save"]'), cartButton = form.querySelector('[data-pc="stage-to-cart"]');
    const status = form.querySelector('#pc-review-progress');
    const checklist = form.querySelector('#pc-batch-checklist');
    const blockers = collectBatchBlockers(form);
    const hasMissingRows = blockers.some(b => ['tapping', 'material', 'basic'].includes(b.id));
    status.hidden = !total;
    status.textContent = 'CNC 攻丝位置已确认 ' + (total-remaining) + ' / ' + total + ' 件';
    start.hidden = !remaining;
    start.disabled = importBusy;
    start.textContent = remaining === total ? '开始逐件标注' : '继续标注 · 剩余 ' + remaining + ' 件';
    approve.hidden = !stage.items.length;
    approve.disabled = importBusy || !stage.items.length || blockers.length > 0;
    approve.title = blockers.length ? blockers.map(b => b.label).join('；') : '';
    save.formNoValidate = Boolean(remaining);
    save.textContent = remaining ? '暂存本页标注进度' : '保存整批草稿';
    cartButton.disabled = importBusy || !stage.items.length || hasMissingRows;
    cartButton.title = hasMissingRows ? blockers.filter(b => ['tapping', 'material', 'basic'].includes(b.id)).map(b => b.label).join('；') : '';
    const titleEl = form.elements.namedItem('title');
    const teamEl = form.elements.namedItem('teamId');
    const channelEl = form.querySelector('.pc-channel-picker');
    if (titleEl) titleEl.classList.toggle('pc-field-missing', Boolean(stage.items.length) && blockers.some(b => b.id === 'title'));
    if (teamEl) teamEl.classList.toggle('pc-field-missing', Boolean(stage.items.length) && blockers.some(b => b.id === 'teamId'));
    if (channelEl) channelEl.classList.toggle('pc-block-missing', Boolean(stage.items.length) && blockers.some(b => b.id === 'channel'));
    if (checklist) {
      if (!stage.items.length) {
        checklist.hidden = true;
        checklist.innerHTML = '';
      } else if (blockers.length) {
        checklist.hidden = false;
        checklist.className = 'pc-blocker-box is-blocked';
        checklist.innerHTML = '<div class="pc-blocker-head">' + icon('alert') + '<strong>还有 ' + blockers.length + ' 项未完成，暂不可提交：</strong></div><div class="pc-blocker-list">' + blockers.map(b =>
          b.action
            ? '<button type="button" class="pc-blocker-pill" data-pc="' + esc(b.action) + '">● ' + esc(b.label) + '</button>'
            : '<button type="button" class="pc-blocker-pill" data-do="focus-blocker" data-target="' + esc(b.focusSelector) + '">● ' + esc(b.label) + '</button>'
        ).join('') + '</div>';
      } else {
        checklist.hidden = false;
        checklist.className = 'pc-blocker-box is-ready';
        checklist.innerHTML = '<div class="pc-blocker-head">' + icon('check') + '<strong>攻丝、材料与采购分支已齐全，可直接整批提交。</strong></div>';
      }
    }
  }
  let stageStockTimer = null;
  let stageStockAbort = null;
  const stageStockHits = new Map();

  function renderStageStockBadge(key) {
    const hit = stageStockHits.get(String(key));
    if (!hit || (!hit.hasStock && !hit.hasTransit)) return '';
    if (hit.hasStock) {
      const top = hit.stockMatches[0];
      return '<div class="pc-stock-pill' + (hit.hasExactStock ? ' is-exact' : '') + '">' + icon('stock') + '库存已有：' + esc(top.name) + '（' + esc(top.quantity) + ' ' + esc(top.unit) + '）</div>';
    }
    const t = hit.transitMatches[0];
    return '<div class="pc-stock-pill">' + icon('clock') + '在途待入库：' + esc(t.name) + '（' + esc(t.quantity) + ' ' + esc(t.unit) + '）</div>';
  }

  function updateStageStockDom() {
    const banner = document.querySelector('#pc-stage-stock-summary');
    for (const slot of document.querySelectorAll('[data-stage-stock-key]')) {
      slot.innerHTML = renderStageStockBadge(slot.dataset.stageStockKey);
    }
    if (!banner) return;
    const matchedKeys = stage.items.filter(it => stageStockHits.get(String(it._key))?.hasStock);
    if (!matchedKeys.length) {
      banner.hidden = true;
      banner.innerHTML = '';
      return;
    }
    banner.innerHTML = '<span>' + icon('stock') + ' <strong>库存配对提醒：</strong>待提交清单中有 <strong>' + matchedKeys.length + '</strong> 项在本地仓库已有库存，请确认是否仍需重复发件。</span>' + action('stage-select-stocked', '勾选已有库存项');
    banner.hidden = false;
  }

  function scheduleStageStockMatch(immediate = false) {
    clearTimeout(stageStockTimer);
    stageStockAbort?.abort();
    if (!document.querySelector('#pc-stage-rows')) return;
    if (!stage.items.length) {
      stageStockHits.clear();
      updateStageStockDom();
      return;
    }
    const run = () => {
      const ctrl = new AbortController();
      stageStockAbort = ctrl;
      const payloadItems = stage.items.map((it, idx) => ({
        key: String(it._key || idx),
        name: it.name || '',
        spec: it.spec || '',
        category: itemCategory(it),
        material: it.material || '',
        package: it.meta?.package || '',
        lcscCode: it.meta?.lcscCode || '',
      }));
      api('/inventory/match', {
        method: 'POST',
        signal: ctrl.signal,
        data: { items: payloadItems },
      }).then(res => {
        if (ctrl.signal.aborted || !Array.isArray(res?.results)) return;
        stageStockHits.clear();
        for (const r of res.results) stageStockHits.set(String(r.key), r);
        updateStageStockDom();
      }).catch(() => {});
    };
    if (immediate) run();
    else stageStockTimer = setTimeout(run, 220);
  }

  function stageTeamContext() {
    const teamId = stage.teamId || '';
    const teamName = kit.meta?.()?.teams?.find(t => t.id === teamId)?.name || '';
    return { teamId, teamName };
  }

  function renderStageScrewBadge(item) {
    const check = inspectScrewGrade(item, stageTeamContext());
    if (!check.isScrew) return '';
    const cls = check.status === 'ok_12_9' ? 'is-ok' : (check.status === 'warn_other_grade' ? 'is-danger' : 'is-warn');
    return '<div class="pc-screw-pill ' + cls + '" title="' + esc(check.message) + '">' + esc(check.shortLabel) + '</div>';
  }

  function updateStageScrewDom() {
    const ctx = stageTeamContext();
    const byKey = new Map(stage.items.map((it, idx) => [String(it._key || idx), it]));
    for (const slot of document.querySelectorAll('[data-stage-screw-key]')) {
      const it = byKey.get(slot.dataset.stageScrewKey);
      slot.innerHTML = it ? renderStageScrewBadge(it) : '';
    }
    const banner = document.querySelector('#pc-stage-screw-summary');
    if (!banner) return;
    const sum = summarizeScrewGrades(stage.items, ctx);
    if (!sum.flagged.length) {
      banner.hidden = true;
      banner.classList.remove('is-danger');
      banner.innerHTML = '';
      return;
    }
    const parts = [];
    if (sum.otherCount) parts.push('<strong>' + sum.otherCount + '</strong> 项为非 12.9 级');
    if (sum.missingCount) parts.push('<strong>' + sum.missingCount + '</strong> 项未标注 12.9 级');
    banner.classList.toggle('is-danger', sum.otherCount > 0);
    banner.innerHTML = '<span>' + icon('alert') + ' <strong>12.9级螺丝检测：</strong>待提交清单中 ' + parts.join('、') + '，请核对强度等级。</span>' +
      (sum.missingCount > 0 ? action('stage-apply-screw-129', '未标项设为 12.9级') : '');
    banner.hidden = false;
  }

  function stagingRows() {
    return stage.items.map((item,index)=>{
      const diag = stageRowDiagnostics(item);
      const m = diag.missing;
      const issueText = stageIssues(item);
      const subText = issueText || [item._stepName, item._drawingName].filter(Boolean).join(' + ') || '';
      const rowCls = diag.blocked ? ' class="pc-stage-row-blocked"' : '';
      return '<tr data-stage-row="'+index+'"'+rowCls+'><td><input type="checkbox" data-pc-stage-select="'+index+'" aria-label="选择第 '+(index+1)+' 行"'+(stage.selected.has(index)?' checked':'')+'></td><td><button class="pc-row-index" data-pc="stage-preview" data-index="'+index+'" title="查看此物料">'+(index+1)+'</button></td><td><input class="'+(m.name?'pc-input-missing':'')+'" data-pc-stage-field="name" data-index="'+index+'" aria-label="第 '+(index+1)+' 行名称" value="'+esc(item.name)+'"><div class="pc-cell-sub '+(issueText?'pc-issue':'')+'">'+esc(subText)+'</div><div data-stage-screw-key="'+esc(item._key || index)+'">'+renderStageScrewBadge(item)+'</div><div data-stage-stock-key="'+esc(item._key || index)+'">'+renderStageStockBadge(item._key || index)+'</div>'+partLink(item)+'</td><td><select data-pc-stage-field="category" data-index="'+index+'" aria-label="第 '+(index+1)+' 行类别">'+choices(categories,itemCategory(item))+'</select></td><td><input class="'+(m.quantity?'pc-input-missing':'')+'" type="number" min="1" max="1000000" step="1" data-pc-stage-field="quantity" data-index="'+index+'" aria-label="第 '+(index+1)+' 行数量" value="'+item.quantity+'"></td><td><input class="'+(m.unit?'pc-input-missing':'')+'" data-pc-stage-field="unit" data-index="'+index+'" maxlength="32" aria-label="第 '+(index+1)+' 行单位" value="'+esc(item.unit)+'"></td><td><input data-pc-stage-field="spec" data-index="'+index+'" aria-label="第 '+(index+1)+' 行规格" value="'+esc(item.spec)+'"></td><td><input data-pc-stage-field="note" data-index="'+index+'" maxlength="1000" aria-label="第 '+(index+1)+' 行单件备注" placeholder="选填" value="'+esc(item.note)+'"></td><td><input class="'+(m.material?'pc-input-missing':'')+'" data-pc-stage-field="material" data-index="'+index+'" aria-label="第 '+(index+1)+' 行材料" placeholder="'+(isPart(item)?'必填（如 铝合金 6061）':'选填')+'" value="'+esc(item.material)+'"></td><td><input type="number" min="0" step="0.01" data-pc-stage-field="unitPriceCents" data-index="'+index+'" aria-label="第 '+(index+1)+' 行预算单价" value="'+(item.unitPriceCents?item.unitPriceCents/100:'')+'" placeholder="待核价"></td><td><input data-pc-stage-field="url" data-index="'+index+'" aria-label="第 '+(index+1)+' 行购买链接" placeholder="商品链接" value="'+esc(item.url)+'"></td><td>'+action('stage-remove','×','data-index="'+index+'" aria-label="移除第 '+(index+1)+' 行"')+'</td></tr>';
    }).join('');
  }
  function stageTable() {
    if (!document.querySelector('#pc-stage-rows')) { updateReviewActions(); return; }
    document.querySelector('#pc-stage-count').textContent=stage.items.length+' 项';
    document.querySelector('#pc-stage-rows').innerHTML=stagingRows();
    document.querySelector('#pc-stage-empty').hidden=Boolean(stage.items.length);
    document.querySelector('#pc-stage-table').hidden=!stage.items.length;
    document.querySelector('#pc-stage-selected').textContent='已选 '+stage.selected.size+' 项';
    const blockedCount = stage.items.filter(it => stageRowDiagnostics(it).blocked).length;
    document.querySelector('#pc-stage-issues').textContent = blockedCount ? '待提交清单中有 ' + blockedCount + ' 行未处理完（红色/琥珀色高亮标出），补齐后即可提交。' : '';
    updateStageScrewDom();
    scheduleStageStockMatch();
    updateReviewActions();
  }
  function importPage() {
    restoreStage();
    if (!stage.teamId && kit.defaultTeamId) stage.teamId = kit.defaultTeamId();
    dispose();
    const stepBtn = !kit.canUseMachining || kit.canUseMachining() ? '<a class="btn" href="#machining">单件 STEP 3D 标注</a>' : '';
    const bulkMatOptions = ['铝合金 6061', '铝合金 7075', '碳纤维板', 'FR-4 玻纤板', '不锈钢 304', '45 号钢', 'POM 赛钢', '尼龙 PA12', '光敏树脂', 'PLA / PETG'].map(v => '<option value="' + esc(v) + '"></option>').join('');
    view.innerHTML='<div class="breadcrumb"><a href="#submit">'+icon('back')+' 返回按专业发起采购</a> · <a href="#requests">采购工作台</a></div><div class="heading"><div><h1>批量导入清单 / BOM</h1></div><div class="actions">'+action('template','下载 BOM 模板')+stepBtn+'</div></div><div class="pc-import-layout"><div class="stack"><section class="panel pc-drop" id="pc-drop"><div>'+icon('upload')+'<b>导入 BOM 或 STEP / DWG</b><div class="buttons">'+action('choose-import','选择文件','',true)+action('choose-folder','选择文件夹')+action('paste-toggle','从 Excel 粘贴')+'</div><input id="pc-import-files" type="file" multiple hidden accept=".zip,.xlsx,.csv,.tsv,.step,.stp,.dwg"><input id="pc-import-folder" type="file" multiple webkitdirectory hidden><p id="pc-import-progress" role="status"></p></div></section><section class="panel pc-padding" id="pc-paste" hidden><label for="pc-paste-text"><b>粘贴含表头的表格区域</b></label><textarea id="pc-paste-text" rows="6" placeholder="名称&#9;规格&#9;封装&#9;立创商城编号&#9;数量&#9;购买链接"></textarea><div class="buttons">'+action('parse-paste','解析为明细','',true)+'</div></section><section class="panel"><div class="panel-head"><h2>'+icon('list')+'待提交清单 <span class="counter" id="pc-stage-count"></span></h2></div><div class="pc-stage-tools"><label class="check-row"><input type="checkbox" id="pc-stage-all">全选</label><span id="pc-stage-selected"></span><select id="pc-bulk-category" aria-label="批量类别">'+choices(categories,'CNC')+'</select>'+action('stage-apply-category','应用类别')+'<input id="pc-bulk-quantity" type="number" min="1" value="1" aria-label="批量数量">'+action('stage-apply-quantity','应用数量')+'<input id="pc-bulk-material" list="pc-bulk-material-list" placeholder="批量材料（如 铝合金 6061）" aria-label="批量材料"><datalist id="pc-bulk-material-list">'+bulkMatOptions+'</datalist>'+action('stage-apply-material','应用材料')+action('stage-remove-selected','移除所选')+'</div><p class="inline-error pc-padding" id="pc-stage-issues"></p><div id="pc-stage-screw-summary" class="pc-screw-stage-banner" role="status" hidden></div><div id="pc-stage-stock-summary" class="pc-stock-stage-banner" role="status" hidden></div><div id="pc-stage-empty" class="empty"><h2>暂无待提交清单</h2></div><div class="table-wrap pc-stage-table" id="pc-stage-table"><table><thead><tr><th></th><th>#</th><th>名称 / 交付文件</th><th>类别</th><th>数量</th><th>单位</th><th>规格</th><th>单件备注</th><th>材料</th><th>预算单价</th><th>购买链接</th><th></th></tr></thead><tbody id="pc-stage-rows"></tbody></table></div></section></div><aside class="stack pc-import-side"><section class="panel"><div class="panel-head"><h2>'+icon('file')+'本次申请</h2></div><form id="pc-batch-form" class="panel-body stack">'+implicitSubmitGuard+'<label class="field"><span>日期批次标题</span><input name="title" maxlength="200" required value="'+esc(stage.title)+'"></label>'+renderChannelPicker({ value: stage.procurementChannel || '', esc })+kit.teamField(stage.teamId)+'<label class="field"><span>用途 / 交付说明</span><textarea name="notes" rows="3" maxlength="4000">'+esc(stage.notes)+'</textarea></label><p class="muted" id="pc-review-progress" role="status"></p><div id="pc-batch-checklist" class="pc-blocker-box" role="status" aria-live="polite" hidden></div><button type="button" class="btn primary" data-pc="stage-review" hidden>开始逐件标注</button><button type="submit" class="btn primary" name="intent" value="submit">'+icon('check')+'整批提交组长审批</button><button type="submit" class="btn" name="intent" value="save">保存整批草稿</button>'+action('stage-to-cart',icon('cart')+'并入本次采购单')+'</form></section><section class="panel"><div class="panel-head"><h2>物料快速查看</h2></div><div id="pc-stage-preview" class="pc-inline-preview"><div class="pc-preview-message">未选择物料</div></div></section></aside></div>';
    stageTable();
  }
  function merge(items) { if(stage.items.length+items.length>1000)throw new Error('每批最多 1000 项，请先提交当前批次。');stage.items.push(...items.map(item=>({...item,_key:kit.toKey()}))); }
  async function importFiles(files) {
    if(importBusy)return;importBusy=true;document.querySelector('#pc-stage-table').inert=true;const progress=document.querySelector('#pc-import-progress');
    try {
      const all=[...files],archives=all.filter(file=>/\.(zip|xlsx|csv|tsv)$/i.test(file.name)),cad=all.filter(file=>/\.(step|stp|dwg)$/i.test(file.name));
      if(!archives.length&&!cad.length)throw new Error('没有找到 BOM、Excel、CSV 或 STEP/DWG 文件。');
      for(const file of archives){progress.textContent='正在解析 '+file.name+'…';const response=await fetchChecked('/api/procurement/imports?name='+encodeURIComponent(file.name),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file});const parsed=await response.json();merge(parsed.items);stage.warnings.push(...parsed.warnings);stage.sourceName=file.name;stageTable();}
      const pairs=new Map();
      for(const file of cad){if(!file.size||file.size>64*1024*1024)throw new Error('每个交付文件须为 1 字节～64 MiB。');const relative=(file.webkitRelativePath||file.name).replaceAll('\\','/'),key=relative.replace(/\.[^.]+$/,'').toLowerCase();let pair=pairs.get(key);if(!pair){pair={name:file.name.replace(/\.[^.]+$/,''),process:folderProcess(relative)};pairs.set(key,pair);}const type=/\.dwg$/i.test(file.name)?'drawing':'model';if(pair[type])throw new Error('同一目录有重名交付文件：'+file.name);pair[type]=file;}
      const unpairedCount=[...pairs.values()].filter(pair=>!stage.items.some(item=>!item.fileId&&!item.drawingFileId&&(item.name.toLowerCase()===pair.name.toLowerCase()||item._importNames?.includes(pair.name.toLowerCase())))).length;
      if(stage.items.length+unpairedCount>1000)throw new Error('每批最多 1000 项，请分批导入。');
      const queue=[...pairs.values()];let next=0,done=0;
      const worker=async()=>{while(next<queue.length){const pair=queue[next++],saved={};for(const type of ['model','drawing'])if(pair[type]){progress.textContent='上传交付文件 '+(done+1)+' / '+queue.length+' · '+pair.name;const response=await fetchChecked('/api/procurement/files?name='+encodeURIComponent(pair[type].name),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:pair[type]});saved[type]=(await response.json()).file.id;}const matches=stage.items.filter(item=>!item.fileId&&!item.drawingFileId&&(item.name.toLowerCase()===pair.name.toLowerCase()||item._importNames?.includes(pair.name.toLowerCase())));const item=matches.length===1?matches[0]:null;const added={kind:pair.process==='标准件'?'standard':'machining',category:knownCategory(pair.process)||'其他',name:pair.name,quantity:1,unit:'件',unitPriceCents:0,spec:'',note:'',url:'',material:'',process:pair.process,threads:[],fileId:saved.model||null,drawingFileId:saved.drawing||null,_stepName:pair.model?.name||'',_drawingName:pair.drawing?.name||''};if(item){if(item._declaredCategory!=='标准件' && added.fileId && (item._declaredCategory || added.category!=='标准件') && !item.url){item.kind='machining'; if(!item._declaredCategory)item.category=added.category; if(!item.process)item.process=pair.process;} Object.assign(item,{fileId:added.fileId,drawingFileId:added.drawingFileId,_stepName:added._stepName,_drawingName:added._drawingName});}else merge([added]);done++;if(done%6===0||done===queue.length)stageTable();}};
      const results=await Promise.allSettled(Array.from({length:Math.min(3,queue.length)},worker));const failed=results.find(result=>result.status==='rejected');if(failed)throw failed.reason;
      progress.textContent='已导入 '+stage.items.length+' 项';notify(progress.textContent);
      if(stage.warnings.some(message=>!message.includes('尚未配对')))notify(stage.warnings.filter(message=>!message.includes('尚未配对')).join('；'),true);
    }catch(error){if(progress)progress.textContent=error.message;notify(error.message,true);}finally{importBusy=false;const table=document.querySelector('#pc-stage-table');if(table)table.inert=false;stageTable();}
  }
  function payload(form) {
    if(importBusy)throw new Error('交付文件仍在上传，请等待完成。');if(!stage.items.length)throw new Error('请先导入采购明细。');
    const issue=stage.items.find(stageIssues);if(issue)throw new Error(issue.name+'：'+stageIssues(issue));
    const values=Object.fromEntries(new FormData(form));
    const procurementChannel = String(values.procurementChannel || stage.procurementChannel || '').trim();
    return {title:values.title.trim(),teamId:values.teamId,procurementChannel,notes:values.notes,items:stage.items.map(kit.sendLine)};
  }
  async function submitBatch(form,submit,button) {
    if (importBusy) throw Error('交付文件仍在上传。');
    if (pendingParts().length) {
      if (submit) throw Error('请先逐件确认攻丝位置。');
      if (!storeStage()) throw Error('浏览器无法暂存进度，请保持此页打开。');
      notify('标注进度已暂存，在本标签页重新打开批量申请即可继续。');
      return;
    }
    const data=payload(form);
    if (submit && !['agency', 'public_account'].includes(data.procurementChannel)) {
      form.querySelector('input[name="procurementChannel"]')?.focus?.();
      throw Error('请先选择采购分支（走公司代理或走公账）后再提交组长审批。');
    }
    if (submit) {
      const ctx = { teamId: data.teamId || stage.teamId || '', teamName: kit.meta?.()?.teams?.find(t => t.id === (data.teamId || stage.teamId))?.name || '' };
      const sum = summarizeScrewGrades(stage.items, ctx);
      if (sum.flagged.length && !window.confirm(formatScrewConfirmText(sum.flagged, '整批提交组长审批'))) return;
    }
    if (button) button.disabled=true; form.inert=true;
    try{
      const result=await api('/requests',{method:'POST',data});const id=result.request.id;stage=blank();storeStage();
      let finalState = result.request?.state || '';
      if(submit){try{const acted=await api('/requests/'+id+'/actions',{method:'POST',data:{action:'submit'}});finalState=acted.request?.state||finalState;}catch(error){notify('整批草稿已保存，提交审核失败：'+error.message,true);kit.go('#request/'+id);return;}}
      resetSelection();Object.assign(state,{date:today(),applicant:String(kit.meta().user.id),category:'',requestId:id,itemId:'',q:'',state:'',mine:false,from:'',to:''});
      const doneText = !submit ? '整批草稿已保存。' : finalState === 'ordered' ? '整批申请已提交并自动完成全部审批。' : finalState === 'approved' ? '整批申请已提交并自动通过组长初审，等待采购负责人审批。' : '整批申请已提交组长审核。';
      notify(doneText);kit.go('#requests');
    }finally{form.inert=false;if(button?.isConnected)button.disabled=false;}
  }
  async function handle(event) {
    const imgPick = event.target.closest('[data-pc-img-pick]');
    if (imgPick && inspectorPhotos.length) {
      inspectorPhotoIndex = Number(imgPick.dataset.pcImgPick) || 0;
      const stageEl = document.querySelector('#pc-inline-preview');
      if (stageEl) stageEl.innerHTML = renderInlinePhotoStage(inspectorPhotos, inspectorPhotoIndex, { esc, icon, targetAttr: 'data-pc-img' });
      return;
    }
    const imgZoom = event.target.closest('[data-pc-img-zoom]');
    if (imgZoom && inspectorPhotos.length) {
      const idx = Number(imgZoom.dataset.pcImgZoom) || 0;
      const row = kit.request();
      const item = row?.items?.find(it => it.id === state.itemId);
      kit.openImagePreview?.(inspectorPhotos, idx, item?.name || row?.title || '参考图片');
      return;
    }
    const target=event.target.closest('[data-pc]');
    if(!target) {
      if (event.target.closest('input,select,textarea,label,a[href],button')) return;
      const itemRow = event.target.closest('tr[data-pc-row-inspect]');
      if (itemRow) {
        const item = state.cache.get(itemRow.dataset.pcRowInspect);
        if (item) return inspect(item.requestId, item.id);
      }
      const reqRow = event.target.closest('tr[data-pc-req-inspect]');
      if (reqRow) return inspect(reqRow.dataset.pcReqInspect, '');
      return;
    }
    const command=target.dataset.pc;
    if (command === 'stage-review') {
      const first = pendingParts()[0];
      if (!importBusy && first) { storeStage(); kit.go('#batch-part/' + encodeURIComponent(first._key)); }
      return;
    }
    if(command==='choose-import')return document.querySelector('#pc-import-files').click();
    if(command==='choose-folder')return document.querySelector('#pc-import-folder').click();
    if(command==='paste-toggle'){document.querySelector('#pc-paste').hidden=false;document.querySelector('#pc-paste-text').focus();return;}
    if(command==='parse-paste'){const parsed=await api('/imports?format=paste',{method:'POST',data:{text:document.querySelector('#pc-paste-text').value}});merge(parsed.items);stageTable();notify('已解析 '+parsed.items.length+' 行。');return;}
    if(command==='template'){exportBlob(new Blob(['\uFEFF名称,类别,厂商,规格,单件备注,封装,立创商城编号,数量,单位,单价,材料,购买链接\r\n机加工支架,CNC,铨洲智能制造,80×40×5,优先加工,,,2,件,0,6061铝合金,\r\n内六角螺钉,标准件,怡合达,M3×8,送到3号工位,,,20,颗,0.5,12.9级合金钢,https://example.com/product\r\n贴片电阻 10kΩ,电子元器件,立创商城,±1% 1/10W,主控板备用,0603,C25804,100,个,0.01,,\r\n硅胶线,线材,淘宝,16 AWG,红黑各半,,,5,米,2.50,,\r\n'],{type:'text/csv;charset=utf-8'}),'gitpolar-BOM-template.csv');return;}
    if(command==='stage-apply-screw-129'){const sum=summarizeScrewGrades(stage.items,stageTeamContext());let updated=0;for(const {item,check} of sum.flagged){if(check.status==='warn_missing'&&fixScrewGradeTo129(item,check))updated++;}storeStage();stageTable();notify(updated?('已将 '+updated+' 项未标等级的螺丝设为 12.9级。'):'没有需要补标 12.9 级的螺丝。');return;}
    if(command==='stage-select-stocked'){stage.selected=new Set(stage.items.map((it,idx)=>stageStockHits.get(String(it._key))?.hasStock?idx:-1).filter(idx=>idx>=0));stageTable();notify('已勾选 '+stage.selected.size+' 项已有库存的物料。');return;}
    if(command==='stage-remove'){stage.items.splice(Number(target.dataset.index),1);stage.selected.clear();stageTable();return;}
    if(command==='stage-remove-selected'){stage.items=stage.items.filter((_,index)=>!stage.selected.has(index));stage.selected.clear();stageTable();return;}
    if(command==='stage-apply-category'||command==='stage-apply-quantity'||command==='stage-apply-material'){
      if(!stage.selected.size)throw new Error('请先勾选要批量修改的行。');
      const category=document.querySelector('#pc-bulk-category').value,quantity=Number(document.querySelector('#pc-bulk-quantity').value),material=(document.querySelector('#pc-bulk-material')?.value||'').trim();
      if(command==='stage-apply-quantity'&&(!Number.isInteger(quantity)||quantity<1))throw new Error('数量须为正整数。');
      if(command==='stage-apply-material'&&!material)throw new Error('请先输入或选择要批量应用的材料。');
      for(const index of stage.selected){const item=stage.items[index];if(command==='stage-apply-quantity')item.quantity=quantity;else if(command==='stage-apply-material')item.material=material;else { item.category=category; item._declaredCategory=category; if (!supportsTapping(category)) { item.threads = []; item.plainHoles = []; } }}
      storeStage();stageTable();return;
    }
    if(command==='stage-preview'){dispose();inspectorAbort=new AbortController();return inlinePreview(stage.items[Number(target.dataset.index)],document.querySelector('#pc-stage-preview'));}
    if(command==='stage-to-cart'){if(pendingParts().length)throw Error('请先逐件确认攻丝位置。');const form=document.querySelector('#pc-batch-form'),value=payload(form),draft=kit.cart();if(draft.items.length+stage.items.length>1000)throw new Error('购物车最多 1000 项。');const nextNote=(value.notes||'').trim();let mergedNote=draft.notes||'';if(nextNote){const curNote=mergedNote.trim();if(!curNote)mergedNote=nextNote;else if(!curNote.split('\n').map(s=>s.trim()).includes(nextNote)){mergedNote=curNote+'\n'+nextNote;if(mergedNote.length>4000)throw new Error('合并后的整单申请说明超过 4000 字上限，请先精简后再并入购物车。');}}draft.items.push(...stage.items);if(!draft.title)draft.title=value.title;draft.notes=mergedNote;if(!draft.teamId)draft.teamId=value.teamId;if(!draft.procurementChannel && value.procurementChannel)draft.procurementChannel=value.procurementChannel;stage=blank();storeStage();kit.remember();kit.go('#cart');return;}
    if(command==='inspect') {const item=state.cache.get(target.dataset.id);return inspect(item.requestId,item.id);}
    if(command==='preview-row') {
      const cached=state.cache.get(target.dataset.id);
      if(!cached?.fileId) return;
      const result=await api('/requests/'+encodeURIComponent(cached.requestId));
      const full=result.request.items.find(it=>it.id===cached.id)||cached;
      return kit.openPreview(full);
    }
    if(command==='inspect-request')return inspect(target.dataset.id,'');
    if(command==='inspect-item'){const row=kit.request();if(row&&target.dataset.itemId){dispose();inspectorAbort=new AbortController();return renderInspector(row,target.dataset.itemId,{preserveShell:true});}return;}
    if(command==='open-item-detail'){const row=kit.request();const idx=row?.items?.findIndex(item=>item.id===state.itemId)??-1;if(row&&idx>=0)return kit.openItemDetail?.(idx,row);return;}
    if(command==='preview'){const row=kit.request();return kit.openPreview(row.items.find(item=>item.id===state.itemId));}
    if(command==='fit')return inlineViewer?.fit();
    if(command==='date'){Object.assign(state,{date:target.dataset.date||'',applicant:target.dataset.person||'',from:'',to:'',requestId:'',itemId:''});resetSelection();}
    else if(command==='category'){Object.assign(state,{category:target.dataset.category,requestId:'',itemId:''});resetSelection();}
    else if(command==='mode-items'||command==='mode-requests'){state.mode=command==='mode-items'?'items':'requests';state.requestId='';state.itemId='';}
    else if(command==='next'){state.offset+=100;state.requestId='';state.itemId='';}
    else if(command==='prev'){state.offset=Math.max(0,state.offset-100);state.requestId='';state.itemId='';}
    else if(command==='reset'){Object.assign(state,{q:'',state:'',requestKind:'',procurementChannel:'',cncChannel:'',date:'',applicant:'',category:'',mine:false,from:'',to:'',requestId:'',itemId:''});resetSelection();}
    else if(command==='clear-selection'){state.selected.clear();return kit.render();}
    else if(command==='select-matching'){const p=parameters();p.set('limit','500');for(let offset=0;offset<data.total;offset+=500){p.set('offset',offset);const page=await api('/workbench?'+p);for(const item of page.items){state.selected.add(item.id);state.cache.set(item.id,item);}}return kit.render();}
    else if(command==='quote') { await kit.quoteUI.start([...state.selected],target); resetSelection();return; }
    else if(command==='export'){if(!state.selected.size)throw new Error('请先勾选要导出的物料。');target.disabled=true;try{const response=await fetchChecked('/api/procurement/export',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({itemIds:[...state.selected]})});exportBlob(await response.blob(),'gitpolar-procurement-'+today()+'.zip');}finally{target.disabled=false;}return;}
    else if(command==='approve'){const ids=[...new Set([...state.selected].map(id=>state.cache.get(id)?.requestId).filter(Boolean))],requests=data.requests.filter(row=>ids.includes(row.id));if(!requests.length)throw new Error('请先勾选要审核的物料。');if(requests.some(row=>!kit.actionsFor(row).includes('approve')))throw new Error('所选批次包含无权审核或不在待审核状态的申请。');const agencyCnt=requests.filter(r=>r.requestKind!=='cnc'&&r.procurementChannel==='agency').length,pubCnt=requests.filter(r=>r.requestKind!=='cnc'&&r.procurementChannel==='public_account').length,cncCnt=requests.filter(r=>r.requestKind==='cnc').length;const branchBits=[agencyCnt?`走公司代理 ${agencyCnt} 张`:'',pubCnt?`走公账（需后补发票） ${pubCnt} 张`:'',cncCnt?`CNC 加工 ${cncCnt} 张`:''].filter(Boolean).join('、');const dialog=document.querySelector('#pc-bulk-dialog');dialog.querySelector('p').textContent='所选 '+state.selected.size+' 项明细属于 '+requests.length+' 张申请'+(branchBits?'（含：'+branchBits+'）':'')+'。审核以整张申请为单位，将通过这些申请内的全部明细。';dialog.dataset.ids=JSON.stringify(ids);dialog.showModal();return;}
    else if(command==='confirm-approve'){const dialog=document.querySelector('#pc-bulk-dialog'),ids=JSON.parse(dialog.dataset.ids);target.disabled=true;try{let done=0;for(const id of ids){await api('/requests/'+id+'/actions',{method:'POST',data:{action:'approve'}});done++;target.textContent='正在审核 '+done+' / '+ids.length;}notify('已审核通过 '+done+' 张申请。');state.selected.clear();}catch(error){notify('部分申请未完成：'+error.message,true);}finally{dialog.close();target.disabled=false;target.textContent='确认通过这些申请';await kit.render();}return;}
    else if(command==='close-bulk'){document.querySelector('#pc-bulk-dialog').close();return;}
    else if(command!=='refresh')return;
    rememberView();await kit.render();
  }
  view.addEventListener('click',event=>{if(event.target.closest('button[data-implicit-submit]')){event.preventDefault();return;}handle(event).catch(error=>{if(error?.name!=='AbortError')notify(error.message,true);});});
  view.addEventListener('keydown',event=>{
    if (event.key !== 'Enter' || event.target.matches('input,select,textarea,a,button')) return;
    const itemRow = event.target.closest('tr[data-pc-row-inspect]');
    if (itemRow) {
      const item = state.cache.get(itemRow.dataset.pcRowInspect);
      if (item) { event.preventDefault(); inspect(item.requestId, item.id).catch(error => { if (error?.name !== 'AbortError') notify(error.message, true); }); }
      return;
    }
    const reqRow = event.target.closest('tr[data-pc-req-inspect]');
    if (reqRow) { event.preventDefault(); inspect(reqRow.dataset.pcReqInspect, '').catch(error => { if (error?.name !== 'AbortError') notify(error.message, true); }); }
  });
  document.addEventListener('click',event=>{if(event.target.closest('#pc-bulk-dialog'))handle(event).catch(error=>{if(error?.name!=='AbortError')notify(error.message,true);});});
  view.addEventListener('input',event=>{
    const el=event.target;
    if(el.dataset.pcStageField){
      const item=stage.items[Number(el.dataset.index)],field=el.dataset.pcStageField;
      if(field==='category'){ item._declaredCategory=el.value; if (!supportsTapping(el.value)) { item.threads = []; item.plainHoles = []; } }
      item[field]=field==='quantity'?Number(el.value):field==='unitPriceCents'?Math.round(Number(el.value)*100):el.value;
      const tr = el.closest('tr');
      const diag = stageRowDiagnostics(item);
      const issueText = stageIssues(item);
      if (tr) {
        tr.classList.toggle('pc-stage-row-blocked', diag.blocked);
        for (const fKey of ['name', 'quantity', 'unit', 'material']) {
          const inp = tr.querySelector('[data-pc-stage-field="' + fKey + '"]');
          if (inp) inp.classList.toggle('pc-input-missing', Boolean(diag.missing[fKey]));
        }
        const hint = tr.querySelector('.pc-cell-sub');
        if (hint) {
          hint.textContent = issueText || [item._stepName, item._drawingName].filter(Boolean).join(' + ') || '';
          hint.classList.toggle('pc-issue', Boolean(issueText));
        }
      }
      const blockedCount = stage.items.filter(it => stageRowDiagnostics(it).blocked).length;
      document.querySelector('#pc-stage-issues').textContent = blockedCount ? '待提交清单中有 ' + blockedCount + ' 行未处理完（红色/琥珀色高亮标出），补齐后即可提交。' : '';
      if(['name','spec','material','category','note'].includes(field))updateStageScrewDom();
      if(['name','spec','material','category'].includes(field))scheduleStageStockMatch();
      updateReviewActions();
    }
    if(el.form?.id==='pc-batch-form'&&['title','teamId','notes','procurementChannel'].includes(el.name)){stage[el.name]=el.value;if(el.name==='teamId')updateStageScrewDom();updateReviewActions();}
  });
  view.addEventListener('change',event=>{const el=event.target;
    if (el.form?.id === 'pc-filter' && (el.tagName === 'SELECT' || el.type === 'checkbox')) {
      const input = Object.fromEntries(new FormData(el.form));
      const nextKind = input.requestKind || '';
      Object.assign(state, {
        q: (input.q || '').trim(),
        state: input.state || '',
        requestKind: nextKind,
        procurementChannel: nextKind === 'cnc' ? '' : (input.procurementChannel || ''),
        cncChannel: nextKind === 'cnc' ? (input.cncChannel || '') : '',
        applicant: input.applicant || '',
        mine: Boolean(input.mine),
        from: input.from || '',
        to: input.to || '',
        requestId: '',
        itemId: '',
      });
      if (state.from || state.to) state.date = '';
      resetSelection(); rememberView(); kit.render();
      return;
    }
    if (el.form?.id === 'pc-batch-form' && el.name === 'procurementChannel') {
      stage.procurementChannel = el.value;
      for (const lbl of el.form.querySelectorAll('.pc-channel-option')) {
        lbl.classList.toggle('is-selected', Boolean(lbl.querySelector('input:checked')));
      }
      storeStage();
      updateReviewActions();
      return;
    }
    if (el.dataset.pcStageField === 'process' || el.dataset.pcStageField === 'category') stageTable();
    if (el.dataset.pcStageField || el.form?.id === 'pc-batch-form') { storeStage(); if (el.name === 'teamId') updateStageScrewDom(); updateReviewActions(); }
    if(el.id==='pc-import-files'||el.id==='pc-import-folder'){importFiles(el.files);el.value='';}if(el.id==='pc-stage-all'){stage.selected=new Set(el.checked?stage.items.map((_,i)=>i):[]);stageTable();}if(el.dataset.pcStageSelect!==undefined){const index=Number(el.dataset.pcStageSelect);if(el.checked)stage.selected.add(index);else stage.selected.delete(index);document.querySelector('#pc-stage-selected').textContent='已选 '+stage.selected.size+' 项';}if(el.dataset.pcSelect){if(el.checked)state.selected.add(el.dataset.pcSelect);else state.selected.delete(el.dataset.pcSelect);document.querySelector('#pc-selection').outerHTML=selectionBar();}if(el.hasAttribute('data-pc-select-all')){for(const item of data.items){if(el.checked)state.selected.add(item.id);else state.selected.delete(item.id);}for(const box of view.querySelectorAll('[data-pc-select]'))box.checked=el.checked;document.querySelector('#pc-selection').outerHTML=selectionBar();}});
  view.addEventListener('submit',event=>{const form=event.target;if(form.id==='pc-filter'){event.preventDefault();const input=Object.fromEntries(new FormData(form));const nextKind=input.requestKind||'';Object.assign(state,{q:input.q.trim(),state:input.state,requestKind:nextKind,procurementChannel:nextKind==='cnc'?'':(input.procurementChannel||''),cncChannel:nextKind==='cnc'?(input.cncChannel||''):'',applicant:input.applicant,mine:Boolean(input.mine),from:input.from,to:input.to,requestId:'',itemId:''});if(state.from||state.to)state.date='';resetSelection();rememberView();kit.render();}else if(form.id==='pc-batch-form'){event.preventDefault();const submitter=event.submitter,intent=submitter?.value;if(!submitter||submitter.hasAttribute('data-implicit-submit')||(intent!=='save'&&intent!=='submit'))return;submitBatch(form,intent==='submit',submitter).catch(error=>notify(error.message,true));}});
  view.addEventListener('dragover',event=>{if(event.target.closest('#pc-drop')){event.preventDefault();document.querySelector('#pc-drop').classList.add('dragging');}});
  view.addEventListener('dragleave',event=>{if(event.target.closest('#pc-drop'))document.querySelector('#pc-drop').classList.remove('dragging');});
  view.addEventListener('drop',event=>{if(event.target.closest('#pc-drop')){event.preventDefault();document.querySelector('#pc-drop').classList.remove('dragging');importFiles(event.dataTransfer.files);}});
  return {requestsPage, importPage, dispose, stageItem, reviewPosition, saveReview, reopenReview};
}
