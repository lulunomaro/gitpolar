import { itemCategory } from './categories.js';
import { formatItemMetaSummary } from './disciplines.js';
import { inspectScrewGrade } from './screw-grade.js';
import { renderQuanzhouDfmBadge } from './quanzhou-dfm.js';

export const ORDER_FLOW_STAGES = [
  ['ordered', '已下单'],
  ['pending_shipment', '待发货'],
  ['shipped', '已发货'],
  ['in_transit', '运输中'],
  ['arrived', '到货'],
];

export const CNC_FLOW_LABELS = ['发起采购', '组长批', 'CNC负责人批', '加工中', '待入库', '已入库'];

export const PROCUREMENT_CHANNEL_OPTIONS = [
  { id: 'agency', label: '走公司代理', shortDesc: '公司代理统一采购下单，无需补传公账发票' },
  { id: 'public_account', label: '走公账', shortDesc: '走公账结算，审批后需在申请单中上传发票凭证' },
];

export const CNC_CHANNEL_OPTIONS = [
  {
    id: 'quanzhou',
    label: '发铨洲加工（优先 6.8 元活动）',
    tag: '推荐 · 尽量发 6.8',
    shortDesc: '无特殊情况尽量发铨洲 6.8 活动；上传 STEP 后系统自动检测 DFM，不达标自动标红',
  },
  {
    id: 'inhouse',
    label: '找李然加工（队内自加工）',
    tag: '队内机床',
    shortDesc: '使用队内机床（xhrose wm100）由 CNC 负责人李然排机加工',
  },
];

export function procurementChannelLabel(channel) {
  if (channel === 'agency') return '走公司代理';
  if (channel === 'public_account') return '走公账';
  return '';
}

export function cncChannelLabel(channel) {
  if (channel === 'quanzhou') return '发铨洲加工（优先 6.8 活动）';
  if (channel === 'inhouse') return '找李然加工（队内自加工）';
  return '';
}

export function cncChannelShortLabel(channel) {
  if (channel === 'quanzhou') return '发铨洲 · 6.8优先';
  if (channel === 'inhouse') return '找李然加工';
  return '';
}

export function renderCncChannelBadges(row, { esc, includeCncTag = true, includeDfmSummary = true } = {}) {
  if (!row || row.requestKind !== 'cnc') return '';
  const parts = [];
  if (includeCncTag) parts.push('<span class="badge purple">CNC</span>');
  if (row.cncChannel === 'quanzhou') {
    parts.push('<span class="badge blue pc-cnc-channel-badge is-quanzhou" title="无特殊情况尽量发铨洲 6.8 活动">发铨洲 · 6.8优先</span>');
  } else if (row.cncChannel === 'inhouse') {
    parts.push('<span class="badge teal pc-cnc-channel-badge is-inhouse" title="使用队内机床（xhrose wm100）由李然加工">找李然加工</span>');
  }
  if (includeDfmSummary && Array.isArray(row.items)) {
    const failCount = row.items.filter(it => !it.returnReason && it.quoteState !== 'returned' && it.meta?.quanzhouDfm?.status === 'fail').length;
    if (failCount > 0) {
      parts.push(`<span class="badge red pc-dfm-badge is-fail" title="有 ${failCount} 个零件未通过铨洲 6.8 DFM 检测">✗ ${failCount}件不符合6.8</span>`);
    }
  }
  return parts.join('');
}

export function renderCncChannelPicker({ value = 'quanzhou', name = 'cncChannel', esc } = {}) {
  const current = value === 'inhouse' ? 'inhouse' : value === 'quanzhou' ? 'quanzhou' : '';
  return `<fieldset class="field full pc-channel-fieldset pc-cnc-channel-fieldset">
    <legend>CNC 加工方式 <span class="pc-req-star">*</span></legend>
    <div class="pc-channel-picker" role="radiogroup" aria-label="选择 CNC 加工方式">
      ${CNC_CHANNEL_OPTIONS.map(opt => {
        const checked = current === opt.id;
        return `<label class="pc-channel-option is-${esc(opt.id)}${checked ? ' is-selected' : ''}">
          <input type="radio" name="${esc(name)}" value="${esc(opt.id)}"${checked ? ' checked' : ''}>
          <span class="pc-channel-option-body">
            <span class="pc-channel-option-title"><strong>${esc(opt.label)}</strong><span class="badge ${opt.id === 'quanzhou' ? 'blue' : 'purple'}">${esc(opt.tag)}</span></span>
            <small>${esc(opt.shortDesc)}</small>
          </span>
        </label>`;
      }).join('')}
    </div>
    <small class="pc-cnc-channel-tip">提示：<strong>无特殊情况尽量发铨洲 6.8 活动</strong>；仅当结构/尺寸超 6.8 限制或急需队内自加工时选择「找李然加工」。</small>
  </fieldset>`;
}

export function renderCncChannelApprovalCallout(row, { esc } = {}) {
  if (!row || row.requestKind !== 'cnc') return '';
  const ch = row.cncChannel || '';
  const activeItems = Array.isArray(row.items)
    ? row.items.filter(it => !it.returnReason && it.quoteState !== 'returned')
    : [];
  const failedItems = activeItems.filter(it => it.meta?.quanzhouDfm?.status === 'fail');
  const dfmAlert = failedItems.length
    ? `<div class="pc-dfm-callout-alert"><strong>⚠ 铨洲 6.8 DFM 标红预警：</strong>${failedItems.map(it => `${esc(it.name)}（${Number(it.meta?.quanzhouDfm?.failCount || 1)} 项不达标）`).join('、')}</div>`
    : '';
  if (ch === 'quanzhou') {
    return `<div class="pc-channel-callout is-cnc-quanzhou" role="note">
      <div class="pc-channel-callout-head">
        <strong>CNC 加工方式：发铨洲加工（优先 6.8 元活动）</strong>
        <span class="badge blue">发铨洲 · 6.8优先</span>
      </div>
      <div class="subline">无特殊情况尽量发铨洲 6.8 活动；请核对各零件 STEP 的 6.8 DFM 自动检测结果（不符合项已标红）。</div>
      ${dfmAlert}
    </div>`;
  }
  if (ch === 'inhouse') {
    return `<div class="pc-channel-callout is-cnc-inhouse" role="note">
      <div class="pc-channel-callout-head">
        <strong>CNC 加工方式：找李然加工（队内自加工）</strong>
        <span class="badge purple">队内机床 · xhrose wm100</span>
      </div>
      <div class="subline">由队内 CNC 负责人李然使用队内机床排机加工。</div>
      ${dfmAlert}
    </div>`;
  }
  return dfmAlert ? `<div class="pc-channel-callout is-cnc-quanzhou" role="note">${dfmAlert}</div>` : '';
}

export function renderChannelBadges(row, { esc, includeInvoiceStatus = true } = {}) {
  if (!row || row.requestKind === 'cnc') return '';
  const channel = row.procurementChannel || '';
  if (channel === 'agency') {
    return `<span class="badge blue pc-channel-badge is-agency">走公司代理</span>`;
  }
  if (channel === 'public_account') {
    const parts = [`<span class="badge amber pc-channel-badge is-public">走公账</span>`];
    if (includeInvoiceStatus) {
      const invCount = Number(row.invoiceCount || 0);
      const postApproval = ['approved', 'ordered', 'received', 'stocked'].includes(row.state);
      if (invCount > 0) {
        parts.push(`<span class="badge green pc-invoice-badge is-done">已传发票 ${invCount} 份</span>`);
      } else if (postApproval) {
        parts.push(`<span class="badge red pc-invoice-badge is-pending">待补发票</span>`);
      } else {
        parts.push(`<span class="badge pc-invoice-badge is-later">需后补发票</span>`);
      }
    }
    return parts.join('');
  }
  return '';
}

export function renderChannelPicker({ value = '', name = 'procurementChannel', esc } = {}) {
  const current = value === 'agency' || value === 'public_account' ? value : '';
  return `<fieldset class="field full pc-channel-fieldset">
    <legend>采购分支 <span class="pc-req-star">*</span></legend>
    <div class="pc-channel-picker" role="radiogroup" aria-label="选择采购分支">
      ${PROCUREMENT_CHANNEL_OPTIONS.map(opt => {
        const checked = current === opt.id;
        return `<label class="pc-channel-option is-${esc(opt.id)}${checked ? ' is-selected' : ''}">
          <input type="radio" name="${esc(name)}" value="${esc(opt.id)}"${checked ? ' checked' : ''}>
          <span class="pc-channel-option-body">
            <strong>${esc(opt.label)}</strong>
            <small>${esc(opt.shortDesc)}</small>
          </span>
        </label>`;
      }).join('')}
    </div>
    <small>两者均需组长审批；组长审批时可直接看到本单走公司代理还是走公账。</small>
  </fieldset>`;
}

export function renderChannelApprovalCallout(row, { esc } = {}) {
  if (!row || row.requestKind === 'cnc') return '';
  const channel = row.procurementChannel || '';
  if (channel === 'public_account') {
    const invCount = Number(row.invoiceCount || 0);
    const invHint = invCount > 0
      ? `当前已上传 ${invCount} 份公账发票凭证。`
      : '审批通过进入后续流程后，需在申请单中上传发票凭证。';
    return `<div class="pc-channel-callout is-public" role="note">
      <div class="pc-channel-callout-head">
        <strong>本单采购分支：走公账</strong>
        <span class="badge amber">需后补发票</span>
      </div>
      <div class="subline">${esc(invHint)}</div>
    </div>`;
  }
  if (channel === 'agency') {
    return `<div class="pc-channel-callout is-agency" role="note">
      <div class="pc-channel-callout-head">
        <strong>本单采购分支：走公司代理</strong>
        <span class="badge blue">公司代理</span>
      </div>
      <div class="subline">由公司代理分支采购下单，无需补传公账发票。</div>
    </div>`;
  }
  return '';
}

const ORDER_STAGE_NAMES = Object.fromEntries(ORDER_FLOW_STAGES);

const thumbMemCache = new Map();
const dimMemCache = new Map();
const inflightThumbs = new Map();

// 从旧导入零件名（如 P0400_前脸承力肋_6061 或 碳板_3mm）智能提取可读材质/厚度线索，解决旧单只显示“其他”看不出是什么零件的问题
export function inferPartClues(item) {
  const clues = [];
  const name = String(item.name || '');
  if (!item.material) {
    if (/7075/i.test(name)) clues.push('7075铝合金');
    else if (/6061/i.test(name)) clues.push('6061铝合金');
    else if (/2024|5052/i.test(name)) clues.push('铝合金');
    else if (/304|316|不锈钢/.test(name)) clues.push('不锈钢');
    else if (/45#|45钢|钢/.test(name) && !/钢网/.test(name)) clues.push('钢件');
    else if (/碳纤|碳板|CF/i.test(name)) clues.push('碳纤维');
    else if (/玻纤|FR-?4/i.test(name)) clues.push('玻纤板');
    else if (/POM|赛钢/i.test(name)) clues.push('POM赛钢');
    else if (/(?:^|[_-])PC\d*(?:$|[_-\u4e00-\u9fa5])/i.test(name) || /聚碳酸酯|亚克力/.test(name)) clues.push('PC/工程塑料');
    else if (/尼龙|PA12|光敏树脂|打印/.test(name)) clues.push('3D打印材料');
    else if (/铜/.test(name) && itemCategory(item) !== 'PCB打样') clues.push('铜材');
  }
  const thick = !item.spec && /(?:^|[_-])(\d+(?:\.\d+)?)\s*mm(?:$|[_-])/i.exec(name);
  if (thick) clues.push(`厚 ${thick[1]}mm`);
  return clues;
}

export function formatDimsText(rawDims) {
  if (!rawDims) return '';
  const parts = String(rawDims).split(',').map(Number);
  if (parts.length !== 3 || !parts.every(n => Number.isFinite(n) && n > 0)) return '';
  return `${parts.map(n => Number(n.toFixed(1))).join(' × ')} mm`;
}

const clipText = (value, maxChars) => Array.from(String(value ?? '')).slice(0, maxChars).join('');

function buildCategoryCardDataUri(cat, item) {
  let bg = '#f8fafc', border = '#cbd5e1', accent = '#334155', sub = clipText(cat, 6), graphic = '';
  if (cat === 'PCB打样') {
    bg = '#ecfdf5'; border = '#6ee7b7'; accent = '#047857';
    sub = clipText(String(item.meta?.layers || 'PCB制板').replace(/\s+/g, ''), 7);
    graphic = `<rect x="26" y="16" width="116" height="64" rx="7" fill="#065f46" stroke="#047857" stroke-width="2"/>
      <circle cx="38" cy="28" r="4.5" fill="#fbbf24"/><circle cx="130" cy="28" r="4.5" fill="#fbbf24"/>
      <circle cx="38" cy="68" r="4.5" fill="#fbbf24"/><circle cx="130" cy="68" r="4.5" fill="#fbbf24"/>
      <path d="M46 34h30l12 12h30M46 58h22l14-12h26" fill="none" stroke="#34d399" stroke-width="2.6" stroke-linecap="round"/>
      <rect x="74" y="38" width="20" height="18" rx="2" fill="#0f172a" stroke="#6ee7b7" stroke-width="1.5"/>`;
  } else if (cat === '电子元器件') {
    bg = '#f5f3ff'; border = '#c4b5fd'; accent = '#5b21b6';
    sub = clipText(item.meta?.package || item.meta?.lcscCode || '电子元件', 9);
    graphic = `<g stroke="#64748b" stroke-width="2.4" stroke-linecap="round">
      <path d="M64 14v10M78 14v10M92 14v10M106 14v10M64 72v10M78 72v10M92 72v10M106 72v10"/>
      <path d="M44 32h12M44 44h12M44 56h12M44 64h12M114 32h12M114 44h12M114 56h12M114 64h12"/>
    </g>
    <rect x="55" y="22" width="60" height="50" rx="5" fill="#1e293b" stroke="#475569" stroke-width="2"/>
    <circle cx="66" cy="33" r="3.2" fill="#a78bfa"/>
    <path d="M66 52h36M66 60h24" stroke="#cbd5e1" stroke-width="2" stroke-linecap="round"/>`;
  } else if (cat === '原料') {
    bg = '#fff7ed'; border = '#fdba74'; accent = '#c2410c';
    const isRod = item.meta?.rawShape === '棒材' || item.process === '棒材';
    sub = isRod ? '棒材原料' : '板材原料';
    graphic = isRod
      ? `<rect x="26" y="34" width="108" height="28" rx="14" fill="#ffedd5" stroke="#ea580c" stroke-width="2.2"/>
         <ellipse cx="134" cy="48" rx="10" ry="14" fill="#fed7aa" stroke="#ea580c" stroke-width="2.2"/>
         <line x1="40" y1="44" x2="116" y2="44" stroke="#fb923c" stroke-width="2" stroke-linecap="round"/>`
      : `<polygon points="24,44 68,20 144,20 100,44" fill="#ffedd5" stroke="#ea580c" stroke-width="2" stroke-linejoin="round"/>
         <polygon points="24,44 100,44 100,66 24,66" fill="#fed7aa" stroke="#ea580c" stroke-width="2" stroke-linejoin="round"/>
         <polygon points="100,44 144,20 144,42 100,66" fill="#fdba74" stroke="#ea580c" stroke-width="2" stroke-linejoin="round"/>`;
  } else if (item.drawingFileId || ['碳纤维', '玻璃纤维', '板材', '铝方管'].includes(cat)) {
    bg = '#eff6ff'; border = '#93c5fd'; accent = '#1d4ed8';
    sub = item.drawingFileId ? 'DWG图纸' : clipText(cat, 6);
    graphic = `<rect x="26" y="16" width="116" height="64" rx="5" fill="#ffffff" stroke="#2563eb" stroke-width="2"/>
      <circle cx="42" cy="30" r="4.5" fill="none" stroke="#2563eb" stroke-width="2"/>
      <circle cx="126" cy="30" r="4.5" fill="none" stroke="#2563eb" stroke-width="2"/>
      <circle cx="42" cy="66" r="4.5" fill="none" stroke="#2563eb" stroke-width="2"/>
      <circle cx="126" cy="66" r="4.5" fill="none" stroke="#2563eb" stroke-width="2"/>
      <rect x="64" y="36" width="40" height="24" rx="3" fill="#dbeafe" stroke="#3b82f6" stroke-width="1.6"/>`;
  } else if (cat === '开发板与模块') {
    bg = '#fffbeb'; border = '#fcd34d'; accent = '#b45309';
    sub = '板卡模块';
    graphic = `<rect x="26" y="18" width="116" height="60" rx="6" fill="#1e3a8a" stroke="#1d4ed8" stroke-width="2"/>
      <rect x="20" y="36" width="14" height="22" rx="2" fill="#94a3b8" stroke="#475569" stroke-width="1.5"/>
      <rect x="68" y="30" width="34" height="32" rx="3" fill="#0f172a" stroke="#60a5fa" stroke-width="1.6"/>
      <path d="M44 24h78M44 72h78" stroke="#fbbf24" stroke-width="3" stroke-dasharray="4 5"/>`;
  } else if (cat === '线材') {
    bg = '#f0fdfa'; border = '#5eead4'; accent = '#0f766e';
    sub = '线束接插';
    graphic = `<path d="M36 62 C64 20, 104 74, 132 32" fill="none" stroke="#0d9488" stroke-width="5" stroke-linecap="round"/>
      <path d="M36 68 C64 26, 104 80, 132 38" fill="none" stroke="#ef4444" stroke-width="4" stroke-linecap="round"/>
      <rect x="22" y="54" width="18" height="20" rx="3" fill="#334155"/><rect x="128" y="24" width="18" height="20" rx="3" fill="#334155"/>`;
  } else if (cat === '宣传物料') {
    bg = '#fdf2f8'; border = '#f9a8d4'; accent = '#be185d';
    sub = '宣运物料';
    graphic = `<rect x="44" y="14" width="80" height="58" rx="5" fill="#ffffff" stroke="#db2777" stroke-width="2"/>
      <rect x="54" y="24" width="60" height="20" rx="3" fill="#fce7f3"/>
      <path d="M54 54h42M54 62h28" stroke="#db2777" stroke-width="2.5" stroke-linecap="round"/>
      <path d="M66 72l-8 12M102 72l8 12M52 84h64" stroke="#64748b" stroke-width="2.2" stroke-linecap="round"/>`;
  } else if (cat === '3D打印') {
    bg = '#eef2ff'; border = '#a5b4fc'; accent = '#4338ca';
    sub = '3D打印件';
    graphic = `<polygon points="84,16 126,36 126,68 84,84 42,68 42,36" fill="#e0e7ff" stroke="#4f46e5" stroke-width="2.2" stroke-linejoin="round"/>
      <path d="M42 36l42 18 42-18M84 54v30" fill="none" stroke="#4f46e5" stroke-width="2"/>`;
  } else {
    graphic = `<polygon points="84,16 120,35 120,67 84,84 48,67 48,35" fill="#e2e8f0" stroke="#475569" stroke-width="2.2" stroke-linejoin="round"/>
      <circle cx="84" cy="50" r="13" fill="#ffffff" stroke="#475569" stroke-width="2.2"/>`;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="168" height="120" viewBox="0 0 168 120">
    <rect width="168" height="120" rx="8" fill="${bg}" stroke="${border}" stroke-width="1.2"/>
    <g transform="translate(0, 10)">${graphic}</g>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const stepPlaceholderUri = (() => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="168" height="120" viewBox="0 0 168 120">
    <rect width="168" height="120" rx="8" fill="#f2f4f7"/>
    <polygon points="84,18 128,40 128,78 84,98 40,78 40,40" fill="#dce3ec" stroke="#475569" stroke-width="2.2" stroke-linejoin="round"/>
    <path d="M40 40l44 20 44-20M84 60v38" fill="none" stroke="#475569" stroke-width="2"/>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
})();

// 渲染列表中每一行统一的截图预览框（STEP 真实三维 CAD 截图 / 入库实拍图 / 电子与物料规格预览图）
export function renderVisualThumb(item, { esc, actionAttr = '', parentReq = null } = {}) {
  const cat = itemCategory(item);
  const tagOpen = actionAttr ? `<button type="button"` : `<div`;
  const tagClose = actionAttr ? `</button>` : `</div>`;

  if (item.fileId) {
    const serverHasThumb = item.hasThumb || parentReq?.fileMeta?.[item.fileId]?.hasThumb;
    const cachedUrl = thumbMemCache.get(item.fileId) || (serverHasThumb ? `/api/procurement/files/${encodeURIComponent(item.fileId)}/thumb` : '');
    const inner = cachedUrl
      ? `<img src="${esc(cachedUrl)}" alt="${esc(item.name)} 三维预览" loading="lazy">`
      : `<img data-step-thumb="${esc(item.fileId)}" alt="${esc(item.name)} 三维预览" hidden><img class="pc-thumb-placeholder" src="${esc(stepPlaceholderUri)}" alt="">`;
    return `${tagOpen} class="pc-visual-thumb is-step" ${actionAttr} title="3D 预览">${inner}<span class="pc-thumb-corner">3D</span>${tagClose}`;
  }

  const itemImages = Array.isArray(item.images) ? item.images : [];
  const firstImageId = itemImages[0]?.id || item.imageFileIds?.[0] || item.coverImageId || '';
  if (firstImageId) {
    const countLabel = itemImages.length > 1 ? `${itemImages.length}图` : '附图';
    return `${tagOpen} class="pc-visual-thumb is-photo" ${actionAttr} title="参考图片">
      <img src="/api/procurement/files/${encodeURIComponent(firstImageId)}" alt="${esc(item.name)} 参考图片" loading="lazy">
      <span class="pc-thumb-corner">${esc(countLabel)}</span>
    ${tagClose}`;
  }

  const receiptObj = parentReq?.itemReceipts?.[item.id];
  const receiptId = item.receiptId || receiptObj?.receiptId;
  const hasPhoto = item.hasReceiptPhoto ?? receiptObj?.hasPhoto ?? false;
  if (receiptId && hasPhoto) {
    return `${tagOpen} class="pc-visual-thumb is-photo" ${actionAttr}>
      <img src="/api/warehouse/receipts/${encodeURIComponent(receiptId)}/photo" alt="${esc(item.name)} 入库照片" loading="lazy">
      <span class="pc-thumb-corner">实拍</span>
    ${tagClose}`;
  }

  const cardUri = buildCategoryCardDataUri(cat, item);
  return `${tagOpen} class="pc-visual-thumb is-card" ${actionAttr}>
    <img src="${esc(cardUri)}" alt="${esc(item.name)} 预览图" loading="lazy">
  ${tagClose}`;
}

// 渲染申请批次行的首件截图预览框（与右侧自动选中的首个 STEP 或附图严格一致）
export function renderBatchThumb(row, { esc }) {
  const previews = row.previewItems || [];
  const stepPreview = row.coverStep || previews.find(p => p.fileId);
  if (stepPreview) {
    const cachedUrl = thumbMemCache.get(stepPreview.fileId) || (stepPreview.hasThumb ? `/api/procurement/files/${encodeURIComponent(stepPreview.fileId)}/thumb` : '');
    const inner = cachedUrl
      ? `<img src="${esc(cachedUrl)}" alt="${esc(stepPreview.name)} 三维预览" loading="lazy">`
      : `<img data-step-thumb="${esc(stepPreview.fileId)}" alt="${esc(stepPreview.name)} 三维预览" hidden><img class="pc-thumb-placeholder" src="${esc(stepPlaceholderUri)}" alt="">`;
    return `<div class="pc-visual-thumb is-step"><span class="pc-thumb-corner">${esc(row.itemCount)}项</span>${inner}</div>`;
  }
  const coverImageId = row.coverImage?.id || previews.find(p => p.coverImageId)?.coverImageId || row.images?.[0]?.id || '';
  if (coverImageId) {
    return `<div class="pc-visual-thumb is-photo"><img src="/api/procurement/files/${encodeURIComponent(coverImageId)}" alt="${esc(row.title || '采购附图')}" loading="lazy"><span class="pc-thumb-corner">${esc(row.itemCount)}项</span></div>`;
  }
  const first = previews[0] || { category: '其他', name: row.title || '采购批次' };
  const cardUri = buildCategoryCardDataUri(itemCategory(first), first);
  return `<div class="pc-visual-thumb is-card"><img src="${esc(cardUri)}" alt="" loading="lazy"><span class="pc-thumb-corner">${esc(row.itemCount)}项</span></div>`;
}

export function splitSpecPrefix(rawSpec) {
  const cleaned = String(rawSpec || '')
    .split('\n')
    .filter(l => !l.startsWith('孔备注['))
    .map(l => l.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!cleaned) return { prefix: '', main: '', full: '' };
  const match = /^\[([^\]\n]{1,40})\]\s*([\s\S]+)$/.exec(cleaned);
  if (match && match[2].trim()) {
    return { prefix: match[1].trim(), main: match[2].trim(), full: cleaned };
  }
  return { prefix: '', main: cleaned, full: cleaned };
}

export function renderSpecSpotlight(item, { esc, icon, parentReq = null, compact = false, specOverride = '', copyable = false } = {}) {
  if (!item) return '';
  const m = item.meta && typeof item.meta === 'object' ? item.meta : {};
  const rawSpec = specOverride !== undefined && specOverride !== '' ? specOverride : (item.spec || '');
  const split = splitSpecPrefix(rawSpec);
  const metaFallback = formatItemMetaSummary(item);
  const mainText = split.main || metaFallback || '';
  const prefixText = split.prefix || (m.subCategory && !mainText.includes(m.subCategory) ? m.subCategory : '');
  const notesSpec = String(m.notesSpec || '').trim();
  const cat = itemCategory(item);

  const chips = [];
  const screwCheck = inspectScrewGrade(item, { teamId: parentReq?.teamId, teamName: parentReq?.teamName });
  if (screwCheck.isScrew) {
    const tone = screwCheck.status === 'ok_12_9' ? 'green' : (screwCheck.status === 'warn_other_grade' ? 'red' : 'amber');
    chips.push(`<span class="badge ${tone}" title="${esc(screwCheck.message)}">${esc(screwCheck.shortLabel)}</span>`);
  }
  if (item.material) chips.push(`<span class="pc-spec-chip is-strong">材料：${esc(item.material)}</span>`);
  if (item.process && item.process !== cat) chips.push(`<span class="pc-spec-chip">工艺：${esc(item.process)}</span>`);
  if (m.surface) chips.push(`<span class="pc-spec-chip is-strong">表面：${esc(m.surface)}</span>`);
  if (m.tolerance) chips.push(`<span class="pc-spec-chip is-warn">公差：${esc(m.tolerance)}</span>`);
  if (m.lcscCode) chips.push(`<span class="pc-spec-chip is-code">立创：${esc(m.lcscCode)}</span>`);
  if (m.package) chips.push(`<span class="pc-spec-chip is-code">封装：${esc(m.package)}</span>`);
  if (m.brand) chips.push(`<span class="pc-spec-chip">品牌：${esc(m.brand)}</span>`);
  if (m.designator) chips.push(`<span class="pc-spec-chip">位号：${esc(m.designator)}</span>`);
  if (m.layers) chips.push(`<span class="pc-spec-chip">${esc(m.layers)}</span>`);
  if (m.thicknessMm) chips.push(`<span class="pc-spec-chip">板厚 ${esc(m.thicknessMm)}</span>`);
  if (m.smt) chips.push(`<span class="pc-spec-chip is-warn">SMT：${esc(m.smt)}</span>`);
  const threadsCount = Array.isArray(item.threads) ? item.threads.length : Number(item.threadsCount || 0);
  const threadSummary = Array.isArray(item.threads) && item.threads.length
    ? summarizeThreads(item.threads)
    : threadsCount > 0 ? `${threadsCount} 处攻丝` : '';
  if (threadSummary) chips.push(`<span class="badge green">螺纹 ${esc(threadSummary)}</span>`);
  if (m.quanzhouDfm) {
    const dfmBadge = renderQuanzhouDfmBadge(m.quanzhouDfm, { esc, compact: false });
    if (dfmBadge) chips.push(dfmBadge);
  }

  if (!mainText && !chips.length && !notesSpec) return '';

  const qtyBadge = (item.quantity != null && item.quantity !== '')
    ? `<span class="pc-spec-qty">${esc(item.quantity)} ${esc(item.unit || '')}</span>`
    : '';
  const copyBtn = copyable && mainText
    ? `<button type="button" class="pc-spec-copy-btn" data-do="copy-spec" data-spec="${esc(mainText)}" title="复制规格型号">${icon ? icon('copy') : ''}复制</button>`
    : '';
  const extraHtml = notesSpec
    ? `<div class="pc-spec-card-extra"><strong>${icon ? icon('alert') : ''}特殊规格说明</strong><span class="preserve">${esc(notesSpec)}</span></div>`
    : '';

  return `<div class="pc-spec-card${compact ? ' is-compact' : ''}">
    <div class="pc-spec-card-head">
      <div class="pc-spec-card-label">
        ${icon ? icon('tag') : ''}
        <span>规格型号 / 加工要求</span>
        ${prefixText ? `<span class="pc-spec-prefix-pill">${esc(prefixText)}</span>` : ''}
      </div>
      <div class="pc-spec-card-right">${qtyBadge}${copyBtn}</div>
    </div>
    ${mainText ? `<div class="pc-spec-card-main preserve">${esc(mainText)}</div>` : ''}
    ${chips.length ? `<div class="pc-spec-card-chips">${chips.join('')}</div>` : ''}
    ${extraHtml}
  </div>`;
}

// 渲染条目核心身份区（名称 + 材质/尺寸/螺纹孔数/规格摘要），让列表一行即可看清是什么零件/物料
export function renderItemSummaryBlock(item, { esc, badge, titleHtml, parentReq = null, stepDownloadUrl = '', dwgDownloadUrl = '' }) {
  const cat = itemCategory(item);
  const threadsCount = Array.isArray(item.threads) ? item.threads.length : Number(item.threadsCount || 0);
  const threadSummary = Array.isArray(item.threads) && item.threads.length
    ? summarizeThreads(item.threads)
    : threadsCount > 0 ? `${threadsCount} 处攻丝` : '';
  const dims = formatDimsText(dimMemCache.get(item.fileId) || item.fileDimensions || parentReq?.fileMeta?.[item.fileId]?.dimensions);
  const clues = inferPartClues(item);
  const metaLine = formatItemMetaSummary(item);

  const tags = [];
  tags.push(`<span class="pc-category-label" data-category="${esc(cat)}">${esc(cat)}</span>`);
  if (item.vendor) tags.push(badge(item.vendor, 'blue'));
  if (item.material) tags.push(badge(item.material));
  else if (clues.length) clues.forEach(c => tags.push(badge(c)));
  const screwCheck = inspectScrewGrade(item, { teamId: parentReq?.teamId, teamName: parentReq?.teamName });
  if (screwCheck.isScrew) {
    const color = screwCheck.status === 'ok_12_9' ? 'green' : (screwCheck.status === 'warn_other_grade' ? 'red' : 'amber');
    tags.push(`<span class="badge ${color}" title="${esc(screwCheck.message)}">${esc(screwCheck.shortLabel)}</span>`);
  }
  if (item.process && item.process !== cat) tags.push(`<span class="pc-inline-kv">${esc(item.process)}</span>`);
  if (threadSummary) tags.push(badge(`螺纹 ${threadSummary}`, 'green'));
  if (item.meta?.quanzhouDfm) {
    const dfmBadge = renderQuanzhouDfmBadge(item.meta.quanzhouDfm, { esc, compact: true });
    if (dfmBadge) tags.push(dfmBadge);
  }
  if (dims) {
    tags.push(`<span class="pc-dims-pill" data-dims-for="${esc(item.fileId || '')}">${esc(dims)}</span>`);
  } else if (item.fileId) {
    tags.push(`<span class="pc-dims-pill" data-dims-for="${esc(item.fileId)}" hidden></span>`);
  }
  if (stepDownloadUrl) tags.push(`<a class="badge blue pc-badge-link" href="${esc(stepDownloadUrl)}" download>下载 STEP</a>`);
  if (dwgDownloadUrl) tags.push(`<a class="badge blue pc-badge-link" href="${esc(dwgDownloadUrl)}" download>下载 DWG</a>`);
  else if (item.drawingFileId) tags.push(badge('含DWG', 'blue'));
  if (item.archiveFileId) tags.push(badge('含Gerber.zip', 'green'));
  const imgCount = Array.isArray(item.images) ? item.images.length : (Array.isArray(item.imageFileIds) ? item.imageFileIds.length : 0);
  if (imgCount > 0) tags.push(badge(imgCount > 1 ? `附图 ${imgCount} 张` : '含附图', 'purple'));

  const cleanSpec = String(item.spec || '').split('\n').filter(l => !l.startsWith('孔备注[')).join(' · ').trim();
  const split = splitSpecPrefix(cleanSpec);
  const modelText = split.main || (metaLine && !cleanSpec.includes(metaLine) ? metaLine : '');
  const trimmedModel = modelText.length > 140 ? `${modelText.slice(0, 140)}…` : modelText;
  const specLineHtml = trimmedModel
    ? `<div class="pc-item-spec">${split.prefix ? `<span class="pc-spec-prefix">${esc(split.prefix)}</span>` : ''}<strong class="pc-spec-model">${esc(trimmedModel)}</strong></div>`
    : '';

  return `<div class="pc-item-rich">
    <div class="pc-item-head">${titleHtml}</div>
    <div class="pc-item-tags">${tags.join('')}</div>
    ${specLineHtml}
  </div>`;
}

function summarizeThreads(threads) {
  const counts = new Map();
  for (const t of threads) {
    if (t.kind === 'plain' || !t.thread) continue;
    counts.set(t.thread, (counts.get(t.thread) || 0) + 1);
  }
  if (!counts.size) return `${threads.length} 处`;
  return [...counts.entries()].map(([spec, n]) => `${spec}×${n}`).join(', ');
}

function shortDate(iso) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '';
  const d = new Date(iso);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function summarizeStockActors(row) {
  if (!row) return [];
  if (Array.isArray(row.stockActors) && row.stockActors.length) return row.stockActors.filter(Boolean);
  if (row.itemReceipts && typeof row.itemReceipts === 'object') {
    const ordered = Object.values(row.itemReceipts)
      .filter(r => r?.receivedBy)
      .sort((a, b) => String(a.receivedAt || '').localeCompare(String(b.receivedAt || '')));
    if (ordered.length) return [...new Set(ordered.map(r => r.receivedBy))];
  }
  if (Array.isArray(row.events)) {
    const stockedEvents = row.events.filter(e => (e.action === 'stockItem' || e.action === 'stock') && e.actorName);
    if (stockedEvents.length) return [...new Set(stockedEvents.map(e => e.actorName))];
  }
  return [];
}

function formatStockActors(actors) {
  if (!actors?.length) return '';
  if (actors.length <= 3) return actors.join('、');
  return `${actors.slice(0, 3).join('、')} 等 ${actors.length} 人`;
}

// 计算单件（每个件）的精确进度追踪状态：当前卡在哪个节点、谁审批、是否已入库及入库凭证照片
export function describeItemProgress(item, parentReq = null) {
  const isCnc = (parentReq?.requestKind || item.requestKind) === 'cnc';
  const state = parentReq?.state || item.state || 'draft';
  const leads = (parentReq?.leads || item.leads || []).filter(Boolean);
  const leadText = leads.length ? leads.join('、') : '待指定组长';
  const chiefText = parentReq?.chiefName || item.chiefName || '采购负责人';
  const cncText = parentReq?.cncManagerName || item.cncManagerName || 'CNC负责人';

  if (item.returnReason) {
    const revState = item.returnRevisionState;
    const revMap = isCnc
      ? {
          draft: '草稿修改中',
          rejected: '待申请人修改重提',
          submitted: '重提待组长批',
          approved: '重提待CNC负责人批',
          ordered: '重提加工中',
          received: '重提待入库',
          stocked: '重提件已入库',
        }
      : {
          draft: '草稿修改中',
          rejected: '待申请人修改重提',
          submitted: '重提待组长审',
          approved: '重提待采购审',
          ordered: '重提待入库',
          received: '重提已到货',
          stocked: '重提件已入库',
        };
    const stageIdx = item.returnSourceState === 'ordered' ? 3 : item.returnSourceState === 'approved' ? 2 : 1;
    const actorPrefix = item.returnActorName ? `${item.returnActorName} 退回：` : '原因：';
    return {
      isCnc,
      tone: 'red',
      stepIndex: stageIdx,
      headline: '单件已单独退回',
      approver: `${actorPrefix}${item.returnReason}`,
      warehouse: item.returnRevisionId ? `修订单：${revMap[revState] || revState || '待处理'}` : '待申请人修改重提',
      revisionId: item.returnRevisionId || null,
      receiptId: null,
    };
  }

  if (item.quoteState === 'returned') {
    const revState = item.revisionState;
    const revMap = { draft: '草稿修改中', rejected: '待申请人修改重提', submitted: '重提待组长审', approved: '重提待采购审', ordered: '重提待入库', received: '重提已到货', stocked: '重提件已入库' };
    return {
      isCnc,
      tone: 'amber',
      stepIndex: 2,
      headline: '单件已打回换图',
      approver: item.quoteReason ? `原因：${item.quoteReason}` : '采购打回修改图纸',
      warehouse: item.revisionId ? `修复单：${revMap[revState] || revState}` : '待发起修复重提',
      revisionId: item.revisionId || null,
      receiptId: null,
    };
  }

  if (state === 'draft') {
    return {
      isCnc,
      tone: 'muted',
      stepIndex: 0,
      headline: '草稿待提交',
      approver: `提交后转组长：${leadText}`,
      warehouse: '未入库',
      receiptId: null,
    };
  }

  if (state === 'rejected') {
    const lastAct = parentReq?.lastEventAction || item.lastEventAction;
    const retFrom = parentReq?.returnedFrom || null;
    const byItemReturn = lastAct === 'item_return' || Boolean(retFrom);
    const byProcessing = lastAct === 'cncProcessingReject' || (isCnc && retFrom?.sourceState === 'ordered');
    const byOrder = !isCnc && (lastAct === 'orderReject' || retFrom?.sourceState === 'ordered');
    const byCnc = lastAct === 'cncReject' || (isCnc && retFrom?.sourceState === 'approved');
    const byChief = !isCnc && (lastAct === 'chiefReject' || retFrom?.sourceState === 'approved');
    const actorName = parentReq?.lastEventActor || retFrom?.actorName || item.lastEventActor || '';
    const actor = actorName ? `（${actorName}）` : '';
    return {
      isCnc,
      tone: 'red',
      stepIndex: (byOrder || byProcessing) ? 3 : (byChief || byCnc) ? 2 : 1,
      stageKey: byOrder ? 'unplaced' : null,
      headline: byItemReturn ? '单件退回待修订'
        : byProcessing ? '加工中已退回'
        : byCnc ? 'CNC负责人退回'
        : byOrder ? '未下单已退回'
        : byChief ? '采购审批退回'
        : '组长批退回',
      approver: `退回人${actor} · 待申请人修改重提`,
      warehouse: '未入库',
      receiptId: null,
    };
  }

  if (state === 'submitted') {
    return {
      isCnc,
      tone: 'amber',
      stepIndex: 1,
      headline: isCnc ? '待组长批' : '审批中 · 组长初审',
      approver: `当前审批：${leadText}（本组组长）`,
      warehouse: '未入库',
      receiptId: null,
    };
  }

  if (state === 'approved') {
    if (isCnc) {
      return {
        isCnc: true,
        tone: 'amber',
        stepIndex: 2,
        headline: '待CNC负责人批',
        approver: `当前审批：${cncText}（CNC负责人）`,
        warehouse: '未入库',
        receiptId: null,
      };
    }
    let headline = '审批中 · 采购审批';
    let approver = `当前审批：${chiefText}（采购总负责人）`;
    if (item.quoteState === 'pending' || item.quoteState === 'issue') {
      headline = item.quoteState === 'issue' ? '采购核价异常待处理' : '采购询价中 · 铨洲核价';
      approver = `经办：${chiefText}${item.quoteReason ? ' · ' + item.quoteReason : ''}`;
    } else if (item.quoteState === 'pass' || item.quoteState === 'quoted') {
      const yuan = item.quotePriceCents ? `¥${(item.quotePriceCents / 100).toFixed(2)}` : '已报价';
      headline = `已核价(${yuan}) · 待采购放行`;
      approver = `当前审批：${chiefText}`;
    }
    return {
      isCnc: false,
      tone: 'amber',
      stepIndex: 2,
      headline,
      approver,
      warehouse: '未入库',
      receiptId: null,
    };
  }

  const receipt = parentReq?.itemReceipts?.[item.id] || (item.receiptId ? {
    receiptId: item.receiptId,
    receivedAt: item.receivedAt,
    receivedBy: item.receivedBy,
    stockLocation: item.stockLocation,
    hasPhoto: item.hasReceiptPhoto,
  } : null);

  if (isCnc) {
    if (receipt?.receiptId || state === 'stocked') {
      const loc = receipt?.stockLocation ? ` · 库位 ${receipt.stockLocation}` : '';
      const when = shortDate(receipt?.receivedAt);
      const who = receipt?.receivedBy ? `入库人：${receipt.receivedBy}` : '已验收';
      return {
        isCnc: true,
        tone: 'green',
        stepIndex: 6,
        headline: '✓ 已入库',
        approver: 'CNC 加工与入库均已完成',
        warehouse: `${who}${when ? ' · ' + when : ''}${loc}`,
        pickups: [],
        receiptId: receipt?.receiptId || null,
        hasPhoto: receipt?.hasPhoto ?? true,
      };
    }
    if (state === 'ordered') {
      return {
        isCnc: true,
        tone: 'blue',
        stepIndex: 3,
        headline: '加工中',
        approver: `CNC 负责人加工中：${cncText}`,
        warehouse: '加工完成后进入待入库',
        pickups: [],
        receiptId: null,
      };
    }
    return {
      isCnc: true,
      tone: 'green',
      stepIndex: 4,
      headline: '待入库',
      approver: `CNC 加工已完成（${cncText}）`,
      warehouse: '待拍照入库',
      pickups: [],
      receiptId: null,
    };
  }

  // ordered / received / stocked：审批已全部通过，结合菜鸟物流阶段与入库凭证展示完整总流程
  const itemLog = parentReq?.itemLogistics?.[item.id] || item.itemLogistics || null;
  const pickups = itemLog?.pickups || [];
  if (receipt?.receiptId) {
    const loc = receipt.stockLocation ? ` · 库位 ${receipt.stockLocation}` : '';
    const when = shortDate(receipt.receivedAt);
    const who = receipt.receivedBy ? `入库人：${receipt.receivedBy}` : '已验收';
    return {
      isCnc: false,
      tone: 'green',
      stepIndex: 9,
      headline: '✓ 已拍照入库',
      approver: '审批、到货与入库均已完成',
      warehouse: `${who}${when ? ' · ' + when : ''}${loc}`,
      pickups: [],
      receiptId: receipt.receiptId,
      hasPhoto: receipt.hasPhoto ?? true,
    };
  }

  const stageKey = itemLog?.stage || (state === 'received' ? 'arrived' : 'unplaced');
  if (stageKey === 'unplaced') {
    return {
      isCnc: false,
      tone: 'amber',
      stepIndex: 3,
      stageKey: 'unplaced',
      headline: itemLog?.unassigned ? '未下单 · 待关联包裹' : '未下单',
      approver: '采购审批已通过 · 待下单',
      warehouse: '未入库',
      pickups: [],
      receiptId: null,
    };
  }
  const stageIdx = Math.max(0, ORDER_FLOW_STAGES.findIndex(([k]) => k === stageKey));
  const stageLabel = ORDER_STAGE_NAMES[stageKey] || '已下单';
  const headline = stageKey === 'arrived'
    ? (itemLog?.partial ? `部分到货 (${itemLog.arrivedCount}/${itemLog.parcelCount})` : '到货 · 待取件入库')
    : stageLabel;
  const tone = stageKey === 'arrived' ? 'green' : stageKey === 'pending_shipment' ? 'amber' : 'blue';
  const carrierLine = [itemLog?.carrier, itemLog?.trackingNumber].filter(Boolean).join(' ');
  const approver = carrierLine
    ? `${carrierLine}${itemLog?.lastEvent ? ' · ' + itemLog.lastEvent.slice(0, 42) : ''}`
    : (itemLog?.lastEvent ? itemLog.lastEvent.slice(0, 48) : '采购审批已通过 · 订单跟进中');
  const warehouse = stageKey === 'arrived' ? '待拍照入库' : '未入库';

  return {
    isCnc: false,
    tone,
    stepIndex: 3 + stageIdx,
    stageKey,
    headline,
    approver,
    warehouse,
    pickups,
    receiptId: null,
  };
}

function renderPickupPills(pickups, esc) {
  if (!pickups?.length) return '';
  return `<div class="pc-pickup-inline-list">${pickups.map(p => {
    const station = p.pickupStation ? `<span class="pc-pickup-station-mini">${esc(p.pickupStation)}</span>` : '';
    if (!p.pickupCode) return station ? `<div class="pc-pickup-inline">${station}</div>` : '';
    return `<div class="pc-pickup-inline">
      <span class="pc-pickup-pill">取件码 <b>${esc(p.pickupCode)}</b></span>
      ${station}
      <button type="button" class="pc-copy-mini" data-copy-code="${esc(p.pickupCode)}" title="复制取件码">复制</button>
    </div>`;
  }).join('')}</div>`;
}

// 渲染单件进度追踪单元（普通采购九节点 / CNC 六节点）
export function renderItemProgressCell(item, parentReq, { esc }) {
  const info = describeItemProgress(item, parentReq);
  const step3Label = info.stageKey === 'unplaced' ? '未下单' : '已下单';
  const nodeLabels = info.isCnc
    ? CNC_FLOW_LABELS
    : ['提单', '组长审', '采购审', step3Label, '待发货', '已发货', '运输中', '到货', '入库'];
  const dots = nodeLabels.map((lbl, idx) => {
    const cls = info.stepIndex > idx ? 'done'
      : info.stepIndex === idx ? (info.tone === 'red' ? 'rejected' : 'current')
      : '';
    return `<span class="pc-track-node ${cls}" title="${lbl}"><i></i><small>${lbl}</small></span>`;
  }).join('');

  const canStockNow = info.isCnc
    ? info.stepIndex === 4
    : (info.stepIndex >= 3 && info.stepIndex <= 8);
  const extraLink = info.receiptId && info.hasPhoto !== false
    ? `<a class="pc-proof-link" href="/api/warehouse/receipts/${encodeURIComponent(info.receiptId)}/photo" target="_blank" rel="noopener">查看入库照片</a>`
    : canStockNow
      ? `<a class="pc-proof-link" href="/warehouse/#pending">去拍照入库 ›</a>`
      : info.revisionId
        ? `<a class="pc-proof-link" href="#request/${encodeURIComponent(info.revisionId)}">查看修复单 ›</a>`
        : '';

  return `<div class="pc-item-progress" data-tone="${info.tone}">
    <div class="pc-track-Headline"><span class="badge ${info.tone}">${esc(info.headline)}</span>${extraLink}</div>
    ${renderPickupPills(info.pickups, esc)}
    <div class="pc-mini-track ${info.isCnc ? 'pc-mini-track-cnc' : 'pc-mini-track-full'}" aria-hidden="true">${dots}</div>
    <div class="pc-track-meta">${esc(info.approver)}</div>
    <div class="pc-track-stock">${esc(info.warehouse)}</div>
  </div>`;
}

// 渲染整批申请（每批件）的进度追踪摘要（用于工作台批次列表、我的待办与汇总表）
export function renderBatchProgressCell(row, { esc }) {
  const isCnc = row.requestKind === 'cnc';
  const active = Number(row.activeItemCount ?? row.itemCount ?? 0);
  const stocked = Number(row.stockedItemCount ?? 0);
  const returnedCount = Number(row.returnedItemCount ?? 0);
  const leads = (row.leads || []).filter(Boolean).join('、') || '待指定组长';
  const chief = row.chiefName || '采购负责人';
  const cncName = row.cncManagerName || 'CNC负责人';
  const actorsText = formatStockActors(summarizeStockActors(row));
  const lastStockWhen = shortDate(row.lastStockedAt);
  const log = row.logistics || null;

  const returnedSuffix = returnedCount > 0 ? ` · 已单独退回 ${returnedCount} 项` : '';
  if (isCnc) {
    let badgeText = '草稿', tone = '', stageDetail = '待申请人提交', stockDetail = `有效 ${active} 项${returnedSuffix} · 未入库`;
    let stepIdx = 0;
    let rejected = false;
    if (row.state === 'submitted') {
      badgeText = '待组长批';
      tone = 'amber';
      stageDetail = `当前审批：${leads}（${row.teamName}组长）`;
      stepIdx = 1;
    } else if (row.state === 'approved') {
      badgeText = '待CNC负责人批';
      tone = 'amber';
      stageDetail = `当前审批：${cncName}（CNC负责人）`;
      stepIdx = 2;
    } else if (row.state === 'ordered') {
      badgeText = '加工中';
      tone = 'blue';
      stageDetail = row.cncChannel === 'quanzhou'
        ? `发铨洲外协加工中（经办：${cncName}）`
        : row.cncChannel === 'inhouse'
          ? `找李然队内自加工中（${cncName}）`
          : `CNC 负责人加工中：${cncName}`;
      stockDetail = `有效 ${active} 项${returnedSuffix} · 加工完成后入库`;
      stepIdx = 3;
    } else if (row.state === 'received') {
      badgeText = stocked > 0 ? `待入库 · 已入库 ${stocked}/${active}` : '待入库';
      tone = 'green';
      stageDetail = stocked > 0 && actorsText ? `已入库人：${actorsText}` : `CNC 已加工完成（${cncName}）· 待拍照入库`;
      stockDetail = `已拍照入库 ${stocked} / ${active} 项`;
      stepIdx = 4;
    } else if (row.state === 'stocked') {
      badgeText = `✓ 已入库 (${stocked}/${active})`;
      tone = 'green';
      stageDetail = actorsText ? `入库人：${actorsText}` : 'CNC 加工与入库已完成';
      stockDetail = `全部 ${active} 项均已拍照入库${lastStockWhen ? ' · ' + lastStockWhen : ''}`;
      stepIdx = 6;
    } else if (row.state === 'rejected') {
      rejected = true;
      badgeText = row.lastEventAction === 'item_return' || row.returnedFrom
        ? '单件退回待修订'
        : row.lastEventAction === 'cncProcessingReject'
          ? '加工中已退回'
          : row.lastEventAction === 'cncReject'
            ? 'CNC负责人退回'
            : '组长批退回';
      tone = 'red';
      stepIdx = row.lastEventAction === 'cncProcessingReject' || row.returnedFrom?.sourceState === 'ordered'
        ? 3
        : (row.lastEventAction === 'cncReject' || row.returnedFrom?.sourceState === 'approved') ? 2 : 1;
      stageDetail = `${row.lastEventActor ? row.lastEventActor + '退回' : '需修改重提'}${row.lastEventNote ? '：' + row.lastEventNote.slice(0, 36) : ''}`;
    }
    const cncTrack = `<div class="pc-mini-track pc-mini-track-cnc" aria-label="CNC 流程">${CNC_FLOW_LABELS.map((lbl, idx) => {
      const cls = stepIdx > idx ? 'done' : stepIdx === idx ? (rejected ? 'rejected' : 'current') : '';
      return `<span class="pc-track-node ${cls}"><i></i><small>${lbl}</small></span>`;
    }).join('')}</div>`;
    const showBar = ['received', 'stocked'].includes(row.state) && active > 0;
    return `<div class="pc-batch-progress">
      <div class="pc-track-Headline">${renderCncChannelBadges(row, { esc })}<span class="badge ${tone}">${esc(badgeText)}</span></div>
      ${cncTrack}
      <div class="pc-track-meta">${esc(stageDetail)}</div>
      <div class="pc-track-stock">${esc(stockDetail)}</div>
      ${showBar ? `<progress class="pc-stock-bar" value="${stocked}" max="${Math.max(1, active)}"></progress>` : ''}
    </div>`;
  }

  let badgeText = '草稿', tone = '', stageDetail = '待申请人提交', stockDetail = `有效 ${active} 项${returnedSuffix} · 未入库`, shippingTrack = '', pickupHtml = '';
  if (row.state === 'submitted') {
    badgeText = '审批中 · 待组长审';
    tone = 'amber';
    stageDetail = `当前审批：${leads}（${row.teamName}组长）`;
  } else if (row.state === 'approved') {
    badgeText = row.quotePendingCount ? `铨洲询价中 (${row.quotePendingCount}件)` : '审批中 · 待采购审';
    tone = 'amber';
    stageDetail = `当前审批：${chief}（采购总负责人）`;
  } else if (row.state === 'rejected') {
    badgeText = row.lastEventAction === 'item_return' || row.returnedFrom
      ? '单件退回待修订'
      : row.lastEventAction === 'orderReject'
        ? '未下单已退回'
        : row.lastEventAction === 'chiefReject'
          ? '采购已退回'
          : '组长已退回';
    tone = 'red';
    stageDetail = `${row.lastEventActor ? row.lastEventActor + '退回' : '需修改重提'}${row.lastEventNote ? '：' + row.lastEventNote.slice(0, 36) : ''}`;
  } else if (row.state === 'ordered' || row.state === 'received') {
    const stKey = log?.stage || (row.state === 'received' ? 'arrived' : 'unplaced');
    if (stKey === 'unplaced') {
      badgeText = stocked > 0 ? `未下单 · 入库 ${stocked}/${active}` : '未下单';
      tone = 'amber';
      stageDetail = stocked > 0 && actorsText ? `已入库人：${actorsText}` : '采购已审批 · 待下单';
      stockDetail = `已拍照入库 ${stocked} / ${active} 项`;
      shippingTrack = `<div class="pc-mini-track" aria-label="发货阶段"><span class="pc-track-node current"><i></i><small>未下单</small></span>${ORDER_FLOW_STAGES.map(([, lbl]) => `<span class="pc-track-node"><i></i><small>${lbl}</small></span>`).join('')}</div>`;
    } else {
      const stLabel = ORDER_STAGE_NAMES[stKey] || '已下单';
      const stIdx = Math.max(0, ORDER_FLOW_STAGES.findIndex(([k]) => k === stKey));
      if (stKey === 'arrived') {
        badgeText = log?.partial ? `部分到货 (${log.arrivedParcelCount}/${log.parcelCount}包)` : '到货 · 待取件入库';
        tone = 'green';
      } else {
        badgeText = log?.partial ? `${stLabel}（共${log.parcelCount}包）` : stLabel;
        tone = stKey === 'pending_shipment' ? 'amber' : 'blue';
      }
      if (stocked > 0) badgeText += ` · 入库 ${stocked}/${active}`;
      stageDetail = log?.parcelCount
        ? `包裹进度：已到货 ${log.arrivedParcelCount}/${log.parcelCount} 包${stocked > 0 && actorsText ? ` · 已入库人：${actorsText}` : ''}`
        : (stocked > 0 && actorsText ? `已入库人：${actorsText}` : '采购已下单 · 待同步快递包裹');
      stockDetail = `已拍照入库 ${stocked} / ${active} 项`;
      shippingTrack = `<div class="pc-mini-track" aria-label="发货阶段">${ORDER_FLOW_STAGES.map(([, lbl], idx) => {
        const cls = idx < stIdx ? 'done' : idx === stIdx ? 'current' : '';
        return `<span class="pc-track-node ${cls}"><i></i><small>${lbl}</small></span>`;
      }).join('')}</div>`;
      pickupHtml = renderPickupPills(log?.pickupList || [], esc);
    }
  } else if (row.state === 'stocked') {
    badgeText = `✓ 已全部入库 (${stocked}/${active})`;
    tone = 'green';
    stageDetail = actorsText ? `入库人：${actorsText}` : '全流程已完成';
    stockDetail = `全部 ${active} 项均已拍照入库${lastStockWhen ? ' · ' + lastStockWhen : ''}`;
  }

  const showBar = ['ordered', 'received', 'stocked'].includes(row.state) && active > 0;
  return `<div class="pc-batch-progress">
    <div class="pc-track-Headline"><span class="badge ${tone}">${esc(badgeText)}</span></div>
    ${pickupHtml}
    ${shippingTrack}
    <div class="pc-track-meta">${esc(stageDetail)}</div>
    <div class="pc-track-stock">${esc(stockDetail)}</div>
    ${showBar ? `<progress class="pc-stock-bar" value="${stocked}" max="${Math.max(1, active)}"></progress>` : ''}
  </div>`;
}

// 渲染申请详情页顶部的总流程看板（普通采购五步+物流 / CNC 六步：发起采购→组长批→CNC负责人批→加工中→待入库→已入库）
export function renderRequestTrackerBanner(row, meta, { esc, icon }) {
  const isCnc = row.requestKind === 'cnc';
  const active = Number(row.activeItemCount ?? row.items?.length ?? 0);
  const stocked = Number(row.stockedItemCount ?? row.items?.filter(it => it.receiptId).length ?? 0);
  const returned = Number(row.returnedItemCount ?? row.items?.filter(it => it.quoteState === 'returned' || it.returnReason).length ?? 0);
  const leads = (row.leads || []).filter(Boolean).join('、') || '待管理员指定';
  const chief = row.chiefName || meta?.chief?.name || '待管理员指定';
  const cncName = row.cncManagerName || (meta?.cncManagers?.length ? meta.cncManagers.map(c => c.name).join('、') : meta?.cncPrincipal?.name) || '待管理员指定';
  const actorsText = formatStockActors(summarizeStockActors(row));
  const log = row.logistics || null;

  const events = row.events || [];
  const lastSubmit = [...events].reverse().find(e => ['submit', 'resubmit'].includes(e.action));
  const lastWithdraw = row.state === 'draft' ? [...events].reverse().find(e => e.action === 'withdraw') : null;
  const lastLeadApprove = [...events].reverse().find(e => e.action === 'approve');
  const lastChiefApprove = [...events].reverse().find(e => ['chiefApprove', 'order'].includes(e.action));
  const lastCncApprove = [...events].reverse().find(e => e.action === 'cncApprove');
  const lastCncComplete = [...events].reverse().find(e => e.action === 'cncComplete');
  const lastStockEvent = [...events].reverse().find(e => ['stock', 'stockItem'].includes(e.action));
  const lastStockWhen = shortDate(row.lastStockedAt || lastStockEvent?.createdAt);
  const lastReject = row.state === 'rejected' ? [...events].reverse().find(e => ['reject', 'chiefReject', 'orderReject', 'cncReject', 'cncProcessingReject', 'item_return'].includes(e.action)) : null;

  const st = row.state;
  if (isCnc) {
    const isProcessingReject = st === 'rejected' && (lastReject?.action === 'cncProcessingReject' || (lastReject?.action === 'item_return' && row.returnedFrom?.sourceState === 'ordered'));
    const isCncReject = st === 'rejected' && (lastReject?.action === 'cncReject' || (lastReject?.action === 'item_return' && row.returnedFrom?.sourceState === 'approved'));
    const isLeadReject = st === 'rejected' && !isCncReject && !isProcessingReject;

    const c1 = st === 'draft' ? 'current' : 'done';
    const c2 = st === 'draft' ? 'pending'
      : st === 'submitted' ? 'current'
      : isLeadReject ? 'rejected'
      : 'done';
    const c3 = ['draft', 'submitted'].includes(st) || isLeadReject ? 'pending'
      : st === 'approved' ? 'current'
      : isCncReject ? 'rejected'
      : 'done';
    const c4 = ['draft', 'submitted', 'approved'].includes(st) || isLeadReject || isCncReject ? 'pending'
      : st === 'ordered' ? 'current'
      : isProcessingReject ? 'rejected'
      : 'done';
    const c5 = st === 'stocked' ? 'done'
      : st === 'received' ? 'current'
      : 'pending';
    const c6 = st === 'stocked' ? 'done' : 'pending';

    const cncSteps = [
      {
        num: '1', state: c1,
        title: '发起采购',
        detail: `${row.applicantName} · ${row.teamName || '待匹配组'}`,
        sub: st === 'draft'
          ? (lastWithdraw ? `已撤回修改 (${shortDate(lastWithdraw.createdAt)})` : '草稿编辑中，待提交')
          : (lastSubmit ? `提单于 ${shortDate(lastSubmit.createdAt)}` : '已提交'),
      },
      {
        num: '2', state: c2,
        title: '组长批',
        detail: `组长：${leads}`,
        sub: c2 === 'done' && lastLeadApprove ? `${lastLeadApprove.actorName} 通过 (${shortDate(lastLeadApprove.createdAt)})`
          : c2 === 'rejected' && lastReject ? `${lastReject.actorName} 退回：${lastReject.note || ''}`
          : c2 === 'current' ? '等待本组组长审批' : '',
      },
      {
        num: '3', state: c3,
        title: 'CNC负责人批',
        detail: `CNC负责人：${cncName}`,
        sub: c3 === 'done' && lastCncApprove ? `${lastCncApprove.actorName} 通过 (${shortDate(lastCncApprove.createdAt)})`
          : c3 === 'rejected' && lastReject ? `${lastReject.actorName} 退回：${lastReject.note || ''}`
          : c3 === 'current' ? '等待 CNC 负责人审批' : '',
      },
      {
        num: '4', state: c4,
        title: '加工中',
        detail: row.cncChannel === 'quanzhou'
          ? `发铨洲加工（优先6.8）· 经办：${lastCncApprove?.actorName || cncName}`
          : row.cncChannel === 'inhouse'
            ? `找李然加工（队内自加工 · ${lastCncApprove?.actorName || cncName}）`
            : (c4 === 'pending' ? `由 ${cncName} 加工` : `加工负责：${lastCncApprove?.actorName || cncName}`),
        sub: c4 === 'done' && lastCncComplete ? `${lastCncComplete.actorName} 完工 (${shortDate(lastCncComplete.createdAt)})`
          : c4 === 'rejected' && lastReject ? `${lastReject.actorName} 退回：${lastReject.note || ''}`
          : c4 === 'current' ? (row.cncChannel === 'quanzhou' ? '已发铨洲加工中，到货完工后转待入库' : 'CNC 正在加工中，完工后转待入库') : '',
      },
      {
        num: '5', state: c5,
        title: '待入库',
        detail: st === 'received' || st === 'stocked'
          ? (active ? `已入库 ${stocked} / ${active} 项${returned ? `（退回 ${returned} 项）` : ''}` : '暂无待入库件')
          : '加工完成后进入待入库',
        sub: st === 'received'
          ? `${stocked > 0 && actorsText ? `已入库人：${actorsText} · ` : ''}待入库 ${Math.max(0, active - stocked)} 项`
          : st === 'stocked' ? '已全部验收完成' : '',
        bar: active > 0 && ['received', 'stocked'].includes(st) ? `<progress class="pc-stock-bar" value="${stocked}" max="${active}"></progress>` : '',
      },
      {
        num: '6', state: c6,
        title: '已入库',
        detail: st === 'stocked' && actorsText ? `入库人：${actorsText}` : (st === 'stocked' ? '已归档' : '等待入库完成'),
        sub: st === 'stocked'
          ? `全部 ${active} 项已拍照入库${lastStockWhen ? ` (${lastStockWhen})` : ''}`
          : '',
      },
    ];

    const readyStockCallout = st === 'received'
      ? `<div class="pc-pickup-callout" role="region" aria-label="CNC 已加工完成待入库">
          <div class="pc-pickup-callout-main">
            <strong>CNC 加工已完成 · 待拍照入库</strong>
            <div class="subline">已入库 ${stocked} / ${active} 项${lastCncComplete?.note ? ` · 完工备注：${esc(lastCncComplete.note)}` : ''}</div>
          </div>
          <a class="btn primary compact" href="/warehouse/#pending">${icon('stock')}去入库管理拍照入库</a>
        </div>`
      : '';

    return `<section class="panel pc-tracker-banner" aria-label="CNC 加工流程追踪">
      <div class="pc-tracker-grid pc-tracker-grid-6">
        ${cncSteps.map(step => `<div class="pc-tracker-card" data-state="${step.state}">
          <div class="pc-tracker-top">
            <span class="pc-tracker-dot">${step.state === 'done' ? icon('check') : step.num}</span>
            <strong>${esc(step.title)}</strong>
          </div>
          <div class="pc-tracker-who">${esc(step.detail)}</div>
          <div class="pc-tracker-sub">${esc(step.sub)}</div>
          ${step.bar || ''}
        </div>`).join('')}
      </div>
      ${readyStockCallout}
    </section>`;
  }
  const isOrderReject = st === 'rejected' && (lastReject?.action === 'orderReject' || (lastReject?.action === 'item_return' && row.returnedFrom?.sourceState === 'ordered'));
  const isChiefReject = st === 'rejected' && (lastReject?.action === 'chiefReject' || (lastReject?.action === 'item_return' && row.returnedFrom?.sourceState === 'approved'));
  const inOrderPhase = ['ordered', 'received', 'stocked'].includes(st);
  const logStage = log?.stage || (st === 'stocked' || st === 'received' ? 'arrived' : 'unplaced');
  const logStageIdx = inOrderPhase ? ORDER_FLOW_STAGES.findIndex(([k]) => k === logStage) : -1;
  const allArrived = st === 'stocked' || st === 'received' || (inOrderPhase && logStage === 'arrived' && !log?.partial && (log?.parcelCount > 0));

  const s1 = st === 'draft' ? 'current' : 'done';
  const s2 = st === 'draft' ? 'pending'
    : st === 'submitted' ? 'current'
    : (st === 'rejected' && !isChiefReject && !isOrderReject) ? 'rejected'
    : 'done';
  const s3 = ['draft', 'submitted'].includes(st) || (st === 'rejected' && !isChiefReject && !isOrderReject) ? 'pending'
    : st === 'approved' ? 'current'
    : isChiefReject ? 'rejected'
    : 'done';
  const s4 = isOrderReject ? 'rejected'
    : !inOrderPhase ? 'pending'
    : allArrived ? 'done'
    : 'current';
  const s5 = st === 'stocked' ? 'done'
    : inOrderPhase && (stocked > 0 || logStage === 'arrived') ? 'current'
    : 'pending';

  const pickupCount = log?.pickupList?.filter(p => p.pickupCode).length || 0;
  const step4Title = isOrderReject
    ? '未下单退回修改'
    : !inOrderPhase
      ? '订单与菜鸟物流'
      : st === 'stocked'
        ? '包裹已全部到货'
        : logStage === 'unplaced'
          ? '物流 · 未下单'
          : logStage === 'arrived'
            ? (log?.partial ? `部分到货 (${log.arrivedParcelCount}/${log.parcelCount})` : `已到货${pickupCount ? ' · 含取件码' : ''}`)
            : `物流 · ${ORDER_STAGE_NAMES[logStage] || '已下单'}`;
  const step4Detail = isOrderReject
    ? `退回人：${lastReject?.actorName || '负责人/组长'}`
    : !inOrderPhase
      ? ''
      : logStage === 'unplaced'
        ? '未下单'
        : log?.parcelCount
          ? `共 ${log.parcelCount} 个包裹 · 到货 ${log.arrivedParcelCount} 包`
          : (row.trackingNumber ? `运单：${row.trackingNumber}` : '待同步包裹');
  const step4Sub = isOrderReject
    ? `${lastReject?.actorName ? lastReject.actorName + ' 退回：' : ''}${lastReject?.note || '未下单已退回'}`
    : !inOrderPhase
      ? ''
      : logStage === 'unplaced'
        ? ''
        : pickupCount
          ? `取件码：${log.pickupList.map(p => p.pickupCode).filter(Boolean).join('、')}`
          : '';

  const steps = [
    {
      num: '1', state: s1,
      title: st === 'draft' ? (lastWithdraw ? '已主动撤回 · 修改中' : '组员草稿编辑中') : '组员已提单',
      detail: `${row.applicantName} · ${row.teamName || '待匹配组'}`,
      sub: st === 'draft' && lastWithdraw
        ? `撤回于 ${shortDate(lastWithdraw.createdAt)}`
        : (lastSubmit ? `提单于 ${shortDate(lastSubmit.createdAt)}` : '待提交组长初审'),
    },
    {
      num: '2', state: s2,
      title: s2 === 'current' ? '审批中 · 组长初审' : s2 === 'rejected' ? '组长退回修改' : s2 === 'done' ? '组长初审已通过' : '组长初审',
      detail: `组长：${leads}`,
      sub: s2 === 'done' && lastLeadApprove ? `${lastLeadApprove.actorName} 通过 (${shortDate(lastLeadApprove.createdAt)})`
        : s2 === 'rejected' && lastReject ? `${lastReject.actorName} 退回：${lastReject.note || ''}`
        : s2 === 'current' ? '等待本组组长审核确认' : '',
    },
    {
      num: '3', state: s3,
      title: s3 === 'current' ? (row.quotePendingCount ? '采购询价核价中' : '审批中 · 采购审批') : s3 === 'rejected' ? '采购退回修改' : s3 === 'done' ? '采购审批已通过' : '采购审批',
      detail: `采购总负责人：${chief}`,
      sub: s3 === 'done' && lastChiefApprove ? `${lastChiefApprove.actorName} 放行 (${shortDate(lastChiefApprove.createdAt)})`
        : s3 === 'rejected' && lastReject ? `${lastReject.actorName} 退回：${lastReject.note || ''}`
        : s3 === 'current' ? (row.quotePendingCount ? `铨洲待核价 ${row.quotePendingCount} 件` : '等待采购总负责人审批下单') : '',
    },
    {
      num: '4', state: s4,
      title: step4Title,
      detail: step4Detail,
      sub: step4Sub,
    },
    {
      num: '5', state: s5,
      title: st === 'stocked' ? '已全部拍照入库' : inOrderPhase ? `待拍照入库 (${stocked}/${active})` : '到货拍照入库',
      detail: st === 'stocked' && actorsText
        ? `入库人：${actorsText}`
        : (active ? `已入库 ${stocked} / ${active} 项${returned ? `（另有 ${returned} 件已单独退回）` : ''}` : '暂无有效待入库件'),
      sub: st === 'stocked'
        ? (active ? `全部 ${active} 项已入库${returned ? `（另有 ${returned} 件已单独退回）` : ''}${lastStockWhen ? ` (${lastStockWhen})` : ''}` : '已归档')
        : inOrderPhase
          ? `${stocked > 0 && actorsText ? `已入库人：${actorsText} · ` : ''}待入库 ${Math.max(0, active - stocked)} 项`
          : '',
      bar: active > 0 && inOrderPhase ? `<progress class="pc-stock-bar" value="${stocked}" max="${active}"></progress>` : '',
    },
  ];

  const unplacedState = isOrderReject
    ? 'rejected'
    : !inOrderPhase
      ? 'pending'
      : logStage === 'unplaced'
        ? 'current'
        : 'done';
  const orderFlowStrip = `<div class="pc-order-flow-strip" aria-label="订单发货总流程">
    <span class="pc-order-flow-title">${icon('truck')}订单发货总流程：</span>
    <ol class="pc-order-flow-nodes">
      <li class="pc-order-flow-node" data-state="${unplacedState}">
        <span class="pc-order-flow-dot">${unplacedState === 'done' ? icon('check') : '0'}</span>
        <span>${isOrderReject ? '未下单退回' : '未下单'}</span>
      </li>
      ${ORDER_FLOW_STAGES.map(([key, label], idx) => {
        const count = log?.counts?.[key] || 0;
        const nodeState = !inOrderPhase || logStage === 'unplaced'
          ? 'pending'
          : (allArrived || idx < logStageIdx)
            ? 'done'
            : idx === logStageIdx
              ? 'current'
              : 'pending';
        return `<li class="pc-order-flow-node" data-state="${nodeState}">
          <span class="pc-order-flow-dot">${nodeState === 'done' ? icon('check') : (idx + 1)}</span>
          <span>${esc(label)}</span>
          ${count > 0 ? `<em class="pc-order-flow-count">${count}包</em>` : ''}
        </li>`;
      }).join('')}
    </ol>
  </div>`;

  const pickupCallout = (log?.pickupList?.length && st !== 'stocked')
    ? `<div class="pc-pickup-callout" role="region" aria-label="菜鸟驿站到货取件码">
        <div class="pc-pickup-callout-main">
          <strong>${icon('stock')}已到达驿站</strong>
          <div class="pc-pickup-cards">
            ${log.pickupList.map(p => `<div class="pc-pickup-card-item">
              ${p.pickupCode ? `<span class="pc-pickup-code-hero">取件码：<b>${esc(p.pickupCode)}</b></span>` : '<span class="badge green">已到货</span>'}
              ${p.pickupStation ? `<span class="pc-pickup-station">${icon('tag')}${esc(p.pickupStation)}</span>` : ''}
              ${(p.carrier || p.trackingNumber) ? `<span class="muted">${esc([p.carrier, p.trackingNumber].filter(Boolean).join(' '))}</span>` : ''}
              ${p.pickupCode ? `<button type="button" class="btn compact" data-copy-code="${esc(p.pickupCode)}">${icon('copy')}复制</button>` : ''}
            </div>`).join('')}
          </div>
        </div>
        <a class="btn primary compact" href="/warehouse/#pending">${icon('stock')}去入库管理拍照入库</a>
      </div>`
    : '';

  const invCount = Number(row.invoiceCount || 0);
  const invTotal = Number(row.invoiceTotalCents || 0);
  const invPostApproval = ['approved', 'ordered', 'received', 'stocked'].includes(st);
  const channelBanner = row.procurementChannel === 'public_account'
    ? `<div class="pc-invoice-tracker-callout ${invCount > 0 ? 'is-done' : invPostApproval ? 'is-pending' : 'is-upcoming'}" role="region" aria-label="走公账发票要求">
        <div class="pc-invoice-tracker-main">
          <div class="pc-track-Headline">
            <span class="badge amber">走公账分支</span>
            ${invCount > 0
              ? `<span class="badge green">已传发票 ${invCount} 份</span>`
              : invPostApproval
                ? '<span class="badge red">待补发票</span>'
                : '<span class="badge">审批后需提供发票</span>'}
            <strong>${invCount > 0
              ? `已上传 ${invCount} 份公账发票凭证${invTotal > 0 ? `（合计 ¥${(invTotal / 100).toFixed(2)}）` : ''}`
              : invPostApproval
                ? '本单走公账分支，请在下方「公账发票凭证」处补充上传发票'
                : '本单走公账分支，待组长审批通过进入后续流程后需提供发票'}</strong>
          </div>
        </div>
        ${invPostApproval ? `<button type="button" class="btn compact${invCount === 0 ? ' primary' : ''}" data-do="scroll-invoice">${icon('file')}${invCount > 0 ? '查看 / 补充发票' : '去上传发票'}</button>` : ''}
      </div>`
    : row.procurementChannel === 'agency'
      ? `<div class="pc-invoice-tracker-callout is-agency" role="region" aria-label="采购分支说明">
          <div class="pc-track-Headline">
            <span class="badge blue">走公司代理分支</span>
            <span class="subline">本单走公司代理采购，需组长审批与采购跟进，无需补传公账发票。</span>
          </div>
        </div>`
      : '';

  return `<section class="panel pc-tracker-banner" aria-label="本批采购进度追踪">
    <div class="pc-tracker-grid pc-tracker-grid-5">
      ${steps.map(step => `<div class="pc-tracker-card" data-state="${step.state}">
        <div class="pc-tracker-top">
          <span class="pc-tracker-dot">${step.state === 'done' ? icon('check') : step.num}</span>
          <strong>${esc(step.title)}</strong>
        </div>
        <div class="pc-tracker-who">${esc(step.detail)}</div>
        <div class="pc-tracker-sub">${esc(step.sub)}</div>
        ${step.bar || ''}
      </div>`).join('')}
    </div>
    ${orderFlowStrip}
    ${channelBanner}
    ${pickupCallout}
  </section>`;
}

// 渲染批次行内含物料摘要（让批次列表不点进去也能直接看到这批买的是什么东西）
export function renderBatchItemsDigest(row, { esc }) {
  const previews = row.previewItems || [];
  if (!previews.length) return '';
  const chips = previews.map(p => {
    const thumb = p.fileId
      ? (p.hasThumb
          ? `<img src="/api/procurement/files/${encodeURIComponent(p.fileId)}/thumb" alt="" loading="lazy">`
          : `<img data-step-thumb="${esc(p.fileId)}" alt="" hidden>`)
      : p.coverImageId
        ? `<img src="/api/procurement/files/${encodeURIComponent(p.coverImageId)}" alt="" loading="lazy">`
        : '';
    const noteText = String(p.note || '').trim();
    const chipTitle = noteText ? `${p.name} ×${p.quantity}\n单件备注：${noteText}` : `${p.name} ×${p.quantity}`;
    const noteDot = noteText ? '<span class="pc-digest-note-dot" aria-label="含单件备注">注</span>' : '';
    return `<span class="pc-digest-chip${noteText ? ' has-note' : ''}" title="${esc(chipTitle)}">${thumb}<span>${esc(p.name)}</span><small>×${p.quantity}</small>${noteDot}</span>`;
  }).join('');
  const rest = Math.max(0, Number(row.itemCount || 0) - previews.length);
  return `<div class="pc-batch-digest">${chips}${rest > 0 ? `<span class="pc-digest-more">等共 ${row.itemCount} 项</span>` : ''}</div>`;
}

// 渲染批次级备注摘要（聚合单件备注与整单申请备注，便于在批次视图/待办/回收站/流程卡片直接查看）
export function renderBatchNotesSummary(row, { esc, maxItems = 3, includeItemNotes = true } = {}) {
  const itemNotes = includeItemNotes && Array.isArray(row?.itemNotes)
    ? row.itemNotes.filter(entry => String(entry?.note || '').trim())
    : [];
  const reqNote = String(row?.notes || '').trim();
  if (!itemNotes.length && !reqNote) return '';
  const multi = Number(row?.itemCount || 0) > 1 || itemNotes.length > 1;
  const fullTip = [];
  for (const entry of itemNotes) {
    fullTip.push(multi && entry.name ? `${entry.name}：${entry.note}` : entry.note);
  }
  if (reqNote) fullTip.push(`申请备注：${reqNote}`);
  const lines = itemNotes.slice(0, maxItems).map(entry => {
    const prefix = multi && entry.name ? `<strong>${esc(entry.name)}：</strong>` : '';
    return `<div class="pc-batch-note-line">${prefix}${esc(entry.note)}</div>`;
  });
  if (itemNotes.length > maxItems) {
    lines.push(`<div class="pc-batch-note-more">另有 ${itemNotes.length - maxItems} 件单件备注</div>`);
  }
  if (reqNote) {
    lines.push(`<div class="pc-batch-note-line pc-batch-note-req"><strong>申请备注：</strong>${esc(reqNote)}</div>`);
  }
  return `<div class="pc-batch-notes" title="${esc(fullTip.join('\n'))}">${lines.join('')}</div>`;
}

// 异步按视口懒加载渲染尚未生成缩略图的 STEP 零件，并自动回存到 NAS 机械盘缓存
let activeObserver = null;
let activeThumbDownloads = 0;
const thumbDownloadWaiters = [];
async function withThumbDownloadSlot(fn) {
  if (activeThumbDownloads >= 2) {
    await new Promise((resolve) => thumbDownloadWaiters.push(resolve));
  }
  activeThumbDownloads++;
  try {
    return await fn();
  } finally {
    activeThumbDownloads--;
    thumbDownloadWaiters.shift()?.();
  }
}
export function hydrateStepThumbnails(root, { fetchChecked, viewerFactory, fileUrl }) {
  activeObserver?.disconnect();
  const targets = [...root.querySelectorAll('img[data-step-thumb]')];
  if (!targets.length) return;

  async function processImg(img) {
    const fileId = img.dataset.stepThumb;
    if (!fileId || !img.isConnected) return;
    img.removeAttribute('data-step-thumb');

    if (thumbMemCache.has(fileId)) {
      applyThumb(img, fileId, thumbMemCache.get(fileId), dimMemCache.get(fileId));
      return;
    }

    let task = inflightThumbs.get(fileId);
    if (!task) {
      task = (async () => {
        const [bytes, factory] = await Promise.all([
          withThumbDownloadSlot(async () => (await fetchChecked(fileUrl(fileId))).arrayBuffer()),
          viewerFactory(),
        ]);
        const rendered = await factory.renderThumbnail(bytes, { marks: [], width: 176, height: 132 });
        const dimsCsv = rendered.dimensions.map(n => Number(n).toFixed(2)).join(',');
        thumbMemCache.set(fileId, rendered.dataUrl);
        dimMemCache.set(fileId, dimsCsv);
        // 异步上传 PNG 缩略图与三维包络尺寸到 NAS 机械盘顺序缓存，后续所有成员秒开
        if (rendered.blob) {
          fetch(`/api/procurement/files/${encodeURIComponent(fileId)}/thumb?dims=${encodeURIComponent(dimsCsv)}`, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'image/png' },
            body: rendered.blob,
          }).catch(() => {});
        }
        return { url: rendered.dataUrl, dimsCsv };
      })();
      inflightThumbs.set(fileId, task);
      task.finally(() => inflightThumbs.delete(fileId)).catch(() => {});
    }

    try {
      const { url, dimsCsv } = await task;
      applyThumb(img, fileId, url, dimsCsv);
    } catch {
      // 模型解析异常时保留默认立方体占位符，不打断页面浏览
    }
  }

  function applyThumb(img, fileId, url, dimsCsv) {
    if (img.isConnected && url) {
      img.src = url;
      img.hidden = false;
      img.parentElement?.querySelector('.pc-thumb-placeholder')?.remove();
    }
    if (dimsCsv) {
      const text = formatDimsText(dimsCsv);
      for (const pill of document.querySelectorAll(`[data-dims-for="${CSS.escape(fileId)}"]`)) {
        pill.textContent = text;
        pill.hidden = !text;
      }
    }
  }

  if ('IntersectionObserver' in window && !document.hidden) {
    const byHost = new Map();
    activeObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          activeObserver.unobserve(entry.target);
          const targetImg = byHost.get(entry.target);
          if (targetImg) processImg(targetImg);
        }
      }
    }, { rootMargin: '260px 0px' });
    for (const img of targets) {
      const host = img.parentElement || img;
      byHost.set(host, img);
      activeObserver.observe(host);
    }
  } else {
    for (const img of targets.slice(0, 24)) processImg(img);
  }
}
