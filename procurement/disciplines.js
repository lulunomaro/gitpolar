import { inferDiscipline, itemCategory } from './categories.js';
import { renderImageUploader } from './images.js';
import { inspectScrewGrade } from './screw-grade.js';

export const disciplines = [
  {
    id: 'mechanical',
    title: '机械组',
    short: '机械组',
    teamName: '机械组',
    glyph: 'cube',
    summary: '机加工 / 碳板 / 3D打印 / 钣金（导入 STEP · 标螺纹孔、厂商材质工艺）及机械标准件',
    modes: [
      ['machining', '定制加工件（导入 STEP · 标螺纹孔）'],
      ['standard', '机械标准件 / 型材耗材'],
      ['batch', '整包导入 BOM.zip / 文件夹'],
    ],
  },
  {
    id: 'hardware',
    title: '硬件组',
    short: '硬件组',
    teamName: '硬件组',
    glyph: 'layers',
    summary: 'PCB 打样 / SMT 贴片（层数、板厚、阻焊、上传 Gerber.zip）与电子元器件（封装、立创编号）',
    modes: [
      ['pcb', 'PCB 打样 / SMT 贴片'],
      ['component', '电子元器件（封装 / 立创编号）'],
      ['batch', '导入立创 / EDA 元器件 BOM'],
    ],
  },
  {
    id: 'embedded',
    title: '电控组',
    short: '电控组',
    teamName: '电控组',
    glyph: 'part',
    summary: '开发板、电机电调配件、传感器模块、硅胶线材、接插件、电池电源快速提单',
    modes: [],
  },
  {
    id: 'algorithm',
    title: '算法组',
    short: '算法组',
    teamName: '算法组',
    glyph: 'list',
    summary: '工业相机、FA 镜头、激光雷达、算力板/主机、标定板及视觉传感器配件提单',
    modes: [],
  },
  {
    id: 'publicity',
    title: '宣运组',
    short: '宣运组',
    teamName: '宣运组',
    glyph: 'tag',
    summary: '海报展架横幅、摄影摄像灯光器材、队服周边文创、活动场地布置与办公耗材',
    modes: [],
  },
  {
    id: 'raw_material',
    title: '原料采购',
    short: '原料',
    teamName: '',
    alwaysAllowed: true,
    glyph: 'stock',
    summary: '板材 / 棒材毛坯原料采购（填写渠道、材料、原料形状及长宽高尺寸）',
    modes: [],
  },
];

export const rawMaterialShapes = ['板材', '棒材'];
const rawMaterialVendors = ['淘宝 / 天猫', '京东自营', '1688 / 铝材厂家', '怡合达', '米思米', '线下五金建材'];
const rawMaterialChoices = ['铝合金 6061', '铝合金 7075', '铝合金 5052', '碳纤维板', 'FR-4 玻纤板', '不锈钢 304', '45 号钢', 'POM 赛钢', '尼龙 PA6 / PA12', '亚克力 / PC', '黄铜 / 紫铜'];

export const mechanicalVendors = ['铨洲智能制造', '嘉立创 CNC', '嘉立创 3D打印', '嘉立创钣金', '三维猴', '未来工场', '淘宝机加工定制', '米思米 / 怡合达'];
export const mechanicalProcesses = ['CNC 三轴机加工', 'CNC 四轴/五轴加工', '碳纤维板切割', '玻纤板加工', '铝方管激光切管', '光敏树脂 3D打印', '尼龙 PA12 3D打印', '金属 3D打印', '激光切割 + 钣金折弯', '线切割 / 车削'];
export const mechanicalTolerances = ['GB/T 1804-m（中级）', 'GB/T 1804-f（精密）', '±0.05 mm', '±0.10 mm', 'Ra 3.2', 'Ra 1.6', '按配套 DWG 图纸公差'];
const stdMechanicalVendors = ['立创商城', '怡合达', '米思米', '固安捷', '淘宝 / 天猫', '京东自营'];
const stdMechanicalTypes = ['紧固件（螺钉/螺母/垫圈）', '轴承 / 轴套 / 销轴', '铝型材 / 碳管 / 板材', '气动元件 / 气管接头', '同步带 / 同步轮 / 传动件', '机械工具与耗材'];

const pcbVendors = ['嘉立创 PCB', '捷配 PCB', '华秋电路', '猎板', '其他板厂'];
const pcbLayers = ['2 层板', '4 层板', '6 层板', '1 层板', '8 层板'];
const pcbMaterials = ['FR-4 玻纤板', '铝基板', 'FPC 柔性板', '铜基板', '高频板'];
const pcbThicknesses = ['1.6 mm', '1.2 mm', '1.0 mm', '0.8 mm', '2.0 mm', '0.6 mm'];
const pcbCoppers = ['1 oz', '2 oz', '0.5 oz'];
const pcbMasks = ['绿色', '哑光黑', '黑色', '蓝色', '白色', '红色', '紫色', '黄色'];
const pcbFinishes = ['沉金', '无铅喷锡', '有铅喷锡', 'OSP'];
const pcbSmtOptions = ['仅 PCB 裸板打样', '含激光钢网（自行焊接）', '嘉立创 SMT 经济型贴片', '嘉立创 SMT 标准贴片'];

const componentSubTypes = ['MCU / 主控芯片', '电源 / 驱动芯片 / MOS', '贴片电阻 / 电容 / 电感', '连接器 / 排针排母 / 端子座', '晶振 / 传感器 / 二三极管', '其他电子元器件'];
const componentPackages = ['0402', '0603', '0805', '1206', 'SOT-23', 'SOT-223', 'SOIC-8', 'QFN-24', 'QFN-32', 'QFN-48', 'LQFP-48', 'LQFP-64', 'LQFP-100', 'GH1.25', 'SH1.0', 'XT30', 'XT60', '直插 DIP'];
const componentVendors = ['立创商城', '淘宝 / 优信电子', '云汉芯城', '华强北现货', '得捷 / 贸泽'];

const embeddedSubTypes = [
  ['开发板与模块', '开发板 / 核心板'],
  ['开发板与模块', '电机 / 电调配件'],
  ['开发板与模块', '传感器 / 通信模块'],
  ['线材', '硅胶线 / 端子连接线'],
  ['线材', 'XT30 / XT60 / GH1.25 接插件'],
  ['其他', '电池 / 电源 / 调试器'],
];
const embeddedVendors = ['淘宝 / 天猫', '京东自营', '立创商城', '大疆官方商城', '达妙官方店', '正点原子 / 野火'];

const publicitySubTypes = [
  ['宣传物料', '海报 / 展架 / 横幅贴纸'],
  ['宣传物料', '队服服装 / 周边文创'],
  ['开发板与模块', '摄影摄像 / 灯光收音器材'],
  ['其他', '活动场地 / 赛场后勤物资'],
  ['其他', '办公文具 / 日常耗材'],
];
const publicityVendors = ['图文广告快印店', '淘宝 / 天猫', '京东自营', '拼多多', '得力官方旗舰店', '线下采购'];

const stripSubPrefix = (spec, pairs) => {
  let text = String(spec || '').trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [, lbl] of pairs) {
      if (text.startsWith(`[${lbl}]`)) {
        text = text.slice(lbl.length + 2).trim();
        changed = true;
      }
    }
  }
  return text;
};

const todayLabel = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());

export function defaultRequestTitle(disciplineId) {
  const found = disciplines.find(d => d.id === disciplineId);
  return `${todayLabel()} ${found ? found.short : '日常'}采购申请`;
}

export function formatItemMetaSummary(item = {}) {
  const meta = item.meta || {};
  const parts = [];
  if (item.vendor) parts.push(`厂商/渠道：${item.vendor}`);
  if (meta.subType === 'raw_material' || itemCategory(item) === '原料') {
    if (meta.rawShape) parts.push(`形状：${meta.rawShape}`);
    if (item.material) parts.push(`材料：${item.material}`);
    const dims = [
      meta.lengthMm ? `长 ${meta.lengthMm}` : '',
      meta.widthMm ? `宽 ${meta.widthMm}` : '',
      meta.heightMm ? `高 ${meta.heightMm}` : '',
    ].filter(Boolean);
    if (dims.length) parts.push(dims.join(' × '));
    if (meta.notesSpec) parts.push(meta.notesSpec);
  } else if (meta.subType === 'pcb' || itemCategory(item) === 'PCB打样') {
    parts.push(...[meta.layers, meta.thicknessMm ? `板厚 ${meta.thicknessMm}` : '', meta.copperOz ? `铜厚 ${meta.copperOz}` : '',
      meta.solderMask ? `${meta.solderMask}油墨` : '', meta.finish, meta.boardSizeMm ? `尺寸 ${meta.boardSizeMm}` : '', meta.smt].filter(Boolean));
  } else if (meta.subType === 'component' || itemCategory(item) === '电子元器件') {
    if (meta.package) parts.push(`封装 ${meta.package}`);
    if (meta.lcscCode) parts.push(`立创 ${meta.lcscCode}`);
    if (meta.brand) parts.push(meta.brand);
  } else {
    if (meta.tolerance) parts.push(`公差 ${meta.tolerance}`);
    if (meta.surface) parts.push(`表面 ${meta.surface}`);
  }
  return parts.join(' · ');
}

export function workflowBanner() {
  return '';
}

export function renderDisciplineHeader({ activeDiscipline, activeMode, allowedIds = null, esc, icon }) {
  const allowSet = allowedIds ? new Set(allowedIds) : null;
  const cards = disciplines.map(d => {
    const allowed = !allowSet || allowSet.has(d.id);
    const current = allowed && d.id === activeDiscipline;
    return `<button type="button" class="pc-disc-card${current ? ' active' : ''}${allowed ? '' : ' is-locked'}" data-disc="${d.id}" aria-pressed="${current}"${allowed ? '' : ' disabled'}>
      <div class="pc-disc-title">${icon(d.glyph)}<strong>${esc(d.title)}</strong>${allowed ? '' : '<span class="badge pc-lock-pill">仅本组</span>'}</div>
    </button>`;
  }).join('');
  const selected = disciplines.find(d => d.id === activeDiscipline) || disciplines[0];
  const subBar = selected.modes.length ? `<div class="pc-submodes" role="tablist" aria-label="${esc(selected.title)}细分类型">
    ${selected.modes.map(([mode, label]) => `<button type="button" class="btn${activeMode === mode ? ' primary' : ''}" data-disc-mode="${mode}" aria-pressed="${activeMode === mode}">${esc(label)}</button>`).join('')}
  </div>` : `<div class="pc-submodes"><a class="btn compact" href="#import">${icon('upload')}表格批量导入</a></div>`;
  return `<div class="pc-disc-grid">${cards}</div>${subBar}`;
}

export function renderComboInput({
  name,
  id,
  values = [],
  current = '',
  placeholder = '',
  maxlength = 160,
  required = false,
  esc,
}) {
  const optsHtml = values
    .map((v, i) => `<div id="${esc(id)}-opt-${i}" class="pc-combo-option" role="option" aria-selected="false" data-pc-combo-option="${esc(v)}">${esc(v)}</div>`)
    .join('');
  return `<div class="pc-combo" data-pc-combo>` +
    `<input name="${esc(name)}" type="text" autocomplete="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${esc(id)}" maxlength="${maxlength}" value="${esc(current)}" placeholder="${esc(placeholder)}"${required ? ' required' : ''} data-pc-combo-input>` +
    `<span class="pc-combo-arrow" data-pc-combo-arrow aria-hidden="true"></span>` +
    `<div id="${esc(id)}" class="pc-combo-list" role="listbox" data-pc-combo-list hidden>${optsHtml}</div>` +
    `</div>`;
}

export function installProcurementCombos(root = document) {
  let openCombo = null;
  let activeIndex = -1;
  let interactingCombo = null;

  const getParts = combo => {
    if (!combo?.isConnected) return null;
    const input = combo.querySelector('[data-pc-combo-input]');
    const list = combo.querySelector('[data-pc-combo-list]');
    return input && list ? { input, list } : null;
  };

  const visibleOptions = list => [...list.querySelectorAll('[data-pc-combo-option]')].filter(el => !el.hidden);

  function closeCombo(combo = openCombo) {
    if (!combo) return;
    const parts = getParts(combo);
    if (parts) {
      parts.list.hidden = true;
      for (const opt of parts.list.querySelectorAll('[data-pc-combo-option]')) {
        opt.hidden = false;
        opt.setAttribute('aria-selected', 'false');
      }
      parts.input.setAttribute('aria-expanded', 'false');
      parts.input.removeAttribute('aria-activedescendant');
    }
    combo.classList.remove('is-open');
    if (openCombo === combo) {
      openCombo = null;
      activeIndex = -1;
    }
  }

  function setActive(combo, nextIdx, scroll = false) {
    const parts = getParts(combo);
    if (!parts) return;
    const opts = visibleOptions(parts.list);
    for (const opt of parts.list.querySelectorAll('[data-pc-combo-option]')) {
      opt.setAttribute('aria-selected', 'false');
    }
    if (nextIdx < 0 || nextIdx >= opts.length) {
      activeIndex = -1;
      parts.input.removeAttribute('aria-activedescendant');
      return;
    }
    activeIndex = nextIdx;
    const target = opts[nextIdx];
    target.setAttribute('aria-selected', 'true');
    if (target.id) parts.input.setAttribute('aria-activedescendant', target.id);
    if (scroll) target.scrollIntoView?.({ block: 'nearest' });
  }

  function openComboMenu(combo, { filterByInput = false } = {}) {
    const parts = getParts(combo);
    if (!parts || parts.input.disabled || parts.input.readOnly) return;
    if (openCombo && openCombo !== combo) closeCombo(openCombo);
    const raw = parts.input.value.trim();
    const q = filterByInput ? raw.toLocaleLowerCase() : '';
    let visibleCount = 0;
    let currentEl = null;
    for (const opt of parts.list.querySelectorAll('[data-pc-combo-option]')) {
      const val = opt.dataset.pcComboOption || '';
      const match = !q || val.toLocaleLowerCase().includes(q);
      const isCurrent = Boolean(raw) && val === raw;
      opt.hidden = !match;
      opt.classList.toggle('is-current', isCurrent);
      opt.setAttribute('aria-selected', 'false');
      if (match) {
        visibleCount++;
        if (isCurrent) currentEl = opt;
      }
    }
    if (!visibleCount) {
      parts.list.hidden = true;
      combo.classList.remove('is-open');
      parts.input.setAttribute('aria-expanded', 'false');
      parts.input.removeAttribute('aria-activedescendant');
      if (openCombo === combo) openCombo = null;
      activeIndex = -1;
      return;
    }
    openCombo = combo;
    activeIndex = -1;
    parts.input.removeAttribute('aria-activedescendant');
    parts.list.hidden = false;
    combo.classList.add('is-open');
    parts.input.setAttribute('aria-expanded', 'true');
    if (currentEl) currentEl.scrollIntoView?.({ block: 'nearest' });
  }

  function chooseOption(combo, value) {
    const parts = getParts(combo);
    if (!parts) return;
    const changed = parts.input.value !== value;
    parts.input.value = value;
    closeCombo(combo);
    parts.input.focus({ preventScroll: true });
    if (changed) {
      parts.input.dispatchEvent(new Event('input', { bubbles: true }));
      parts.input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  root.addEventListener('pointerdown', event => {
    const target = event.target;
    const inCombo = target?.closest?.('[data-pc-combo]');
    if (openCombo && (!openCombo.isConnected || inCombo !== openCombo)) {
      closeCombo(openCombo);
    }
    interactingCombo = target?.closest?.('[data-pc-combo-list], [data-pc-combo-arrow]') ? inCombo : null;
  }, true);

  const clearInteracting = () => { interactingCombo = null; };
  root.addEventListener('pointerup', clearInteracting, true);
  root.addEventListener('pointercancel', clearInteracting, true);

  root.addEventListener('mousedown', event => {
    if (event.target?.closest?.('[data-pc-combo-option], [data-pc-combo-arrow]')) {
      event.preventDefault();
    }
  }, true);

  root.addEventListener('focusin', event => {
    const combo = event.target?.closest?.('[data-pc-combo]');
    if (openCombo && combo !== openCombo) closeCombo(openCombo);
    if (event.target?.matches?.('[data-pc-combo-input]') && combo) {
      openComboMenu(combo, { filterByInput: false });
    }
  });

  const deferFrame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => Promise.resolve().then(fn);

  root.addEventListener('focusout', event => {
    if (!event.target?.matches?.('[data-pc-combo-input]')) return;
    const combo = event.target.closest('[data-pc-combo]');
    if (!combo) return;
    deferFrame(() => {
      if (openCombo !== combo) return;
      if (interactingCombo === combo) return;
      if (!combo.isConnected || !combo.contains(root.activeElement)) closeCombo(combo);
    });
  });

  root.addEventListener('click', event => {
    const opt = event.target?.closest?.('[data-pc-combo-option]');
    if (opt) {
      event.preventDefault();
      event.stopPropagation();
      const combo = opt.closest('[data-pc-combo]');
      if (combo) chooseOption(combo, opt.dataset.pcComboOption || '');
      return;
    }
    const arrow = event.target?.closest?.('[data-pc-combo-arrow]');
    if (arrow) {
      event.preventDefault();
      event.stopPropagation();
      const combo = arrow.closest('[data-pc-combo]');
      const parts = getParts(combo);
      if (!parts || parts.input.disabled || parts.input.readOnly) return;
      if (!parts.list.hidden) {
        closeCombo(combo);
      } else {
        parts.input.focus({ preventScroll: true });
        openComboMenu(combo, { filterByInput: false });
      }
      return;
    }
    const input = event.target?.closest?.('[data-pc-combo-input]');
    if (input) {
      const combo = input.closest('[data-pc-combo]');
      const parts = getParts(combo);
      if (parts?.list.hidden) openComboMenu(combo, { filterByInput: false });
    }
  }, true);

  root.addEventListener('input', event => {
    if (!event.target?.matches?.('[data-pc-combo-input]')) return;
    const combo = event.target.closest('[data-pc-combo]');
    if (combo) openComboMenu(combo, { filterByInput: true });
  });

  root.addEventListener('keydown', event => {
    if (!event.target?.matches?.('[data-pc-combo-input]')) return;
    if (event.isComposing || event.keyCode === 229) return;
    const combo = event.target.closest('[data-pc-combo]');
    const parts = getParts(combo);
    if (!parts) return;
    if (event.key === 'Escape' && !parts.list.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closeCombo(combo);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const wasHidden = parts.list.hidden;
      if (wasHidden) openComboMenu(combo, { filterByInput: false });
      const opts = visibleOptions(parts.list);
      if (!opts.length) return;
      let nextIdx;
      if (activeIndex < 0) {
        const curIdx = opts.findIndex(o => o.classList.contains('is-current'));
        if (curIdx >= 0 && wasHidden) nextIdx = curIdx;
        else nextIdx = event.key === 'ArrowDown' ? 0 : opts.length - 1;
      } else if (event.key === 'ArrowDown') {
        nextIdx = (activeIndex + 1) % opts.length;
      } else {
        nextIdx = (activeIndex - 1 + opts.length) % opts.length;
      }
      setActive(combo, nextIdx, true);
      return;
    }
    if (event.key === 'Enter' && !parts.list.hidden && activeIndex >= 0) {
      const opts = visibleOptions(parts.list);
      if (opts[activeIndex]) {
        event.preventDefault();
        chooseOption(combo, opts[activeIndex].dataset.pcComboOption || '');
      }
    }
  }, true);

  return { closeAll: () => closeCombo(openCombo) };
}

function datalistInput(name, id, values, current, placeholder, esc, required = false) {
  return renderComboInput({ name, id, values, current, placeholder, maxlength: 160, required, esc });
}

export const implicitSubmitGuard = '<button type="submit" disabled hidden tabindex="-1" aria-hidden="true" data-implicit-submit></button>';

export const VENDOR_BATCH_SHARED_KEYS = [
  'vendor', 'url', 'subCategory', 'category', 'material', 'unit', 'price',
  'embeddedType', 'publicityType', 'itemNote',
];

export function supportsVendorBatch(discipline, mode) {
  return (discipline === 'mechanical' && mode === 'standard')
    || (mode === 'simple' && ['embedded', 'algorithm', 'publicity'].includes(discipline));
}

export function renderScrewGradePill(check, esc) {
  if (!check?.isScrew) return '';
  const cls = check.status === 'ok_12_9'
    ? 'is-ok'
    : (check.status === 'warn_other_grade' ? 'is-danger' : 'is-warn');
  return `<span class="pc-screw-pill ${cls}" title="${esc(check.message)}">${esc(check.shortLabel)}</span>`;
}

export function isVendorBatchRowEmpty(row = {}) {
  return ![row.name, row.spec, row.quantity, row.unit, row.price, row.material]
    .some(v => String(v ?? '').trim() !== '');
}

export function renderVendorBatchRowHtml({ row = {}, index, discipline, shared = {}, esc }) {
  const isMech = discipline === 'mechanical';
  const rowNo = index + 1;
  let gradeHtml = '';
  if (isMech && !isVendorBatchRowEmpty(row)) {
    const check = inspectScrewGrade({
      kind: 'standard',
      discipline: 'mechanical',
      category: shared.category || '标准件',
      name: row.name,
      spec: row.spec || row.name,
      material: String(row.material ?? '').trim() || shared.material || '',
      subCategory: shared.subCategory || '',
      note: shared.itemNote || '',
    });
    gradeHtml = renderScrewGradePill(check, esc);
  }
  return `<tr data-vbatch-tr="${index}">
    <td class="pc-vbatch-no">${rowNo}</td>
    <td class="pc-vbatch-name-cell">
      <input type="text" data-vbatch-row="${index}" data-vbatch-field="name" maxlength="200" value="${esc(row.name)}" placeholder="${isMech ? '例如：M3*8 内六角螺钉' : '例如：物品名称'}" aria-label="第 ${rowNo} 行物品名称">
      ${isMech ? `<div class="pc-vbatch-grade" data-vbatch-grade-row="${index}">${gradeHtml}</div>` : ''}
    </td>
    <td><input type="text" data-vbatch-row="${index}" data-vbatch-field="spec" maxlength="500" value="${esc(row.spec)}" placeholder="${isMech ? '选填，留空同名称' : '选填'}" aria-label="第 ${rowNo} 行规格型号"></td>
    <td class="pc-vbatch-qty-cell"><input type="number" min="1" max="1000000" step="1" data-vbatch-row="${index}" data-vbatch-field="quantity" value="${esc(row.quantity)}" placeholder="1" aria-label="第 ${rowNo} 行数量"></td>
    <td class="pc-vbatch-unit-cell"><input type="text" data-vbatch-row="${index}" data-vbatch-field="unit" maxlength="32" value="${esc(row.unit)}" placeholder="沿用" aria-label="第 ${rowNo} 行单位"></td>
    <td class="pc-vbatch-price-cell"><input type="text" inputmode="decimal" data-vbatch-row="${index}" data-vbatch-field="price" value="${esc(row.price)}" placeholder="沿用" aria-label="第 ${rowNo} 行单价"></td>
    ${isMech ? `<td class="pc-vbatch-mat-cell"><input type="text" data-vbatch-row="${index}" data-vbatch-field="material" maxlength="200" value="${esc(row.material)}" placeholder="沿用" aria-label="第 ${rowNo} 行材质或等级"></td>` : ''}
    <td class="pc-vbatch-act-cell"><button type="button" class="text-btn pc-vbatch-del" data-do="batch-remove-row" data-index="${index}" aria-label="移除第 ${rowNo} 行" title="移除此行">×</button></td>
  </tr>`;
}

function renderVendorBatchSection({ rows, discipline, shared, esc, icon }) {
  const isMech = discipline === 'mechanical';
  const pastePlaceholder = isMech
    ? '每行一件，支持空格 / 逗号 / Tab 分隔，例如：\nM3*8 内六角螺钉 200 颗\nM3*12, 100, 颗\nM4*20\t50\t颗\t12.9级\nM4*30【100个】全牙'
    : '每行一件，支持空格 / 逗号 / Tab 分隔，例如：\n物品A 2 个\n物品B, 5\n物品C\t规格说明\t3\t条';
  return `<div class="field full pc-vendor-batch">
    <div class="pc-vbatch-head">
      <span>同商家物品明细 <small class="muted" id="pc-vbatch-row-hint">（共 ${rows.length} 行，空行自动忽略；数量留空默认 1）</small></span>
      <div class="buttons">
        <button type="button" class="btn compact" data-do="batch-toggle-paste">${icon('upload')}多行快速粘贴</button>
        <button type="button" class="btn compact" data-do="batch-add-row">${icon('plus')}添加一行</button>
        <button type="button" class="btn compact" data-do="batch-add-five">+5 行</button>
      </div>
    </div>
    <div id="pc-vendor-batch-paste" class="pc-vbatch-paste" hidden>
      <label class="field"><span>粘贴多行物品名称（可选附带数量 / 单位 / 材质）</span>
        <textarea id="pc-vendor-batch-paste-text" rows="4" placeholder="${esc(pastePlaceholder)}"></textarea>
      </label>
      <div class="buttons">
        <button type="button" class="btn compact primary" data-do="batch-apply-paste">解析并追加到下方明细</button>
        <button type="button" class="btn compact" data-do="batch-toggle-paste">收起</button>
      </div>
    </div>
    <div class="table-wrap pc-vbatch-wrap">
      <table class="pc-vbatch-table${isMech ? ' is-mech' : ''}">
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">物品名称 *</th>
            <th scope="col">规格型号</th>
            <th scope="col">数量</th>
            <th scope="col">单位</th>
            <th scope="col">单价（元）</th>
            ${isMech ? '<th scope="col">材质 / 等级</th>' : ''}
            <th scope="col"></th>
          </tr>
        </thead>
        <tbody id="pc-vbatch-tbody">
          ${rows.map((row, index) => renderVendorBatchRowHtml({ row, index, discipline, shared, esc })).join('')}
        </tbody>
      </table>
    </div>
  </div>`;
}

export function renderDisciplineForm({
  discipline, mode, item, gerberState, itemImages = null, vendorBatch = null,
  fileUrl = id => `/api/procurement/files/${encodeURIComponent(id)}`,
  esc, icon, field, option, priceInput, categories,
}) {
  const it = item || {}, meta = it.meta || {};
  const canBatch = !item && supportsVendorBatch(discipline, mode);
  const isBatch = canBatch && vendorBatch?.active === true;
  const shared = canBatch && vendorBatch?.shared ? vendorBatch.shared : {};
  const keepShared = vendorBatch?.keepShared != null ? Boolean(vendorBatch.keepShared) : isBatch;
  const hasPreserved = canBatch && Boolean(vendorBatch?.hasPreserved);
  const batchRows = isBatch && Array.isArray(vendorBatch?.rows) && vendorBatch.rows.length
    ? vendorBatch.rows
    : [{ name: '', spec: '', quantity: '', unit: '', price: '', material: '' }];
  const filledBatchCount = isBatch ? batchRows.filter(r => !isVendorBatchRowEmpty(r)).length : 0;
  const keyAttr = esc(it._key || '');
  const openForm = (disc, formMode) => `<form id="discipline-form" data-discipline="${disc}" data-mode="${formMode}" data-key="${keyAttr}" data-entry-mode="${isBatch ? 'batch' : 'single'}">${implicitSubmitGuard}`;
  const modeBar = canBatch ? `<div class="pc-entry-mode-bar">
    <div class="pc-entry-mode-tabs" role="group" aria-label="录入方式">
      <button type="button" class="btn compact" data-do="entry-mode" data-entry-mode="single" aria-pressed="${!isBatch}">单件录入</button>
      <button type="button" class="btn compact" data-do="entry-mode" data-entry-mode="batch" aria-pressed="${isBatch}">同商家多件批量</button>
    </div>
    <span class="subline">${isBatch ? '一次填写商家与链接，下方每行生成一条独立采购明细' : '同一商家购买多件螺丝/耗材时，可切换批量一次录入'}</span>
    ${hasPreserved || isBatch ? '<button type="button" class="text-btn pc-entry-reset" data-do="reset-discipline-form">清空商家与表单</button>' : ''}
  </div>` : '';
  const currentImages = Array.isArray(itemImages) ? itemImages : (it.images || []);
  const itemNoteField = field(
    isBatch ? '公共备注（选填，将写入本批每件）' : '单件备注（选填）',
    `<textarea name="itemNote" rows="2" maxlength="1000" placeholder="例如：此件用途 / 送到几号工位 / 颜色型号特殊要求 / 与哪件配套">${esc(item ? it.note : (shared.itemNote ?? it.note))}</textarea>`,
    true
  );
  const imageField = `<div class="field full" id="item-images-slot">${renderImageUploader({
    scope: 'item',
    images: currentImages,
    esc,
    icon,
    fileUrl,
  })}</div>`;
  const screwGradeHost = discipline === 'mechanical'
    ? '<div id="pc-live-screw-grade" class="pc-screw-grade-host" role="status" aria-live="polite" hidden></div>'
    : '';
  const keepSharedCtrl = canBatch
    ? `<label class="check-row pc-keep-shared"><input type="checkbox" name="keepVendor" value="1"${keepShared ? ' checked' : ''}><span>${isBatch ? '加入后保留商家与公共信息' : '加入后保留商家与链接'}</span></label>`
    : '';
  const submitLabel = isBatch
    ? `<span id="pc-vbatch-submit-label">批量加入本次采购单${filledBatchCount ? `（${filledBatchCount} 件）` : ''}</span>`
    : (item ? '更新此条目' : '加入本次采购单');
  const submitFoot = `${screwGradeHost}<div id="pc-live-stock-match" class="pc-stock-match-host" role="status" aria-live="polite" hidden></div><div class="form-foot">
    ${keepSharedCtrl}
    <div class="buttons">
      <button type="submit" class="btn primary" name="after" value="stay">${icon('plus')}${submitLabel}</button>
    </div>
  </div>`;

  if (discipline === 'raw_material') {
    const currentShape = rawMaterialShapes.includes(meta.rawShape) ? meta.rawShape : '板材';
    const stripMm = val => String(val || '').replace(/\s*mm$/i, '').trim();
    const defaultUnit = it.unit || (currentShape === '棒材' ? '根' : '块');
    return `${openForm('raw_material', 'simple')}
      <div class="fields">
        <div class="field full"><span>原料形状</span><div class="pc-chip-group">
          ${rawMaterialShapes.map(shape => `<label class="pc-chip"><input type="radio" name="rawShape" value="${esc(shape)}"${currentShape === shape ? ' checked' : ''}><span>${esc(shape)}</span></label>`).join('')}
        </div></div>
        ${field('采购渠道', datalistInput('vendor', 'dl-raw-vendor', rawMaterialVendors, it.vendor || '', '例如：淘宝 / 1688 / 京东 / 线下铝材店', esc, true))}
        ${field('材料', datalistInput('material', 'dl-raw-material', rawMaterialChoices, it.material || '', '例如：铝合金 6061 / 铝合金 7075 / 45 号钢 / POM', esc, true))}
        <div class="field full"><span>原料尺寸（长 / 宽 / 高，单位 mm）</span><div class="pc-dims-grid">
          <label class="field"><span>长（mm）</span><input name="lengthMm" type="text" inputmode="decimal" maxlength="40" value="${esc(stripMm(meta.lengthMm))}" placeholder="例如：300" required></label>
          <label class="field"><span>宽（mm）</span><input name="widthMm" type="text" inputmode="decimal" maxlength="40" value="${esc(stripMm(meta.widthMm))}" placeholder="例如：200" required></label>
          <label class="field"><span>高（mm）</span><input name="heightMm" type="text" inputmode="decimal" maxlength="40" value="${esc(stripMm(meta.heightMm))}" placeholder="例如：10" required></label>
        </div></div>
        ${field('原料名称（选填，留空按材料/形状/尺寸自动生成）', `<input name="name" value="${esc(it.name)}" maxlength="200" placeholder="例如：6061-T6 铝板毛坯（留空则自动生成）">`, true)}
        ${field('数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(it.quantity ?? 1)}" required>`)}
        ${field('单位', datalistInput('unit', 'dl-raw-unit', ['块', '根', '张', '条', '件', '米', '套'], defaultUnit, '块 / 根 / 张', esc, true))}
        ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceInput(it.unitPriceCents))}" placeholder="可留空待核价">`)}
        ${field('购买链接（选填）', `<input name="url" type="url" value="${esc(it.url)}" maxlength="2048" placeholder="https://…">`)}
        ${field('补充规格要求（选填）', `<input name="notesSpec" value="${esc(meta.notesSpec ?? '')}" maxlength="300" placeholder="例如：T6 状态 / 精铣平面 / 允许正公差切割余量">`, true)}
        ${itemNoteField}
        ${imageField}
      </div>${submitFoot}</form>`;
  }

  if (discipline === 'mechanical') {
    const subVal = item ? (meta.subCategory || '') : (shared.subCategory ?? '');
    const vendorVal = item ? (it.vendor || '') : (shared.vendor ?? '');
    const matVal = item ? (it.material || '') : (shared.material ?? '');
    const catVal = item ? itemCategory(it) : (shared.category || '标准件');
    const unitVal = item ? (it.unit || '颗') : (shared.unit || '颗');
    const priceVal = item ? priceInput(it.unitPriceCents) : (shared.price ?? '');
    const urlVal = item ? (it.url || '') : (shared.url ?? '');
    if (isBatch) {
      return `${openForm('mechanical', 'standard')}${modeBar}
        <div class="fields">
          ${field('标准件 / 耗材子类', datalistInput('subCategory', 'dl-mech-std-type', stdMechanicalTypes, subVal, '例如：紧固件、轴承、铝型材', esc))}
          ${field('采购渠道 / 厂商（整批共用）', datalistInput('vendor', 'dl-mech-std-vendor', stdMechanicalVendors, vendorVal, '例如：怡合达、米思米、立创、淘宝', esc))}
          ${field('默认材质 / 强度等级（选填）', `<input name="material" value="${esc(matVal)}" maxlength="200" placeholder="例如：12.9级合金钢（各行留空时沿用）">`, false, '螺丝建议填写 12.9级；单行可在表格中单独覆盖')}
          ${field('采购类别', `<select name="category">${['标准件', '铝方管', '板材', '碳纤维', '玻璃纤维', '其他'].map(c => option(c, c, catVal)).join('')}</select>`)}
          ${field('默认单位', datalistInput('unit', 'dl-mech-units', ['颗', '个', '件', '盒', '包', '套', '根', '米'], unitVal, '颗 / 个 / 套', esc, true))}
          ${field('默认预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceVal)}" placeholder="可留空待核价（单行可覆盖）">`)}
          ${field('购买链接（选填，整批共用）', `<input name="url" type="url" value="${esc(urlVal)}" maxlength="2048" placeholder="https://…（同店铺或商品合集链接）">`, true)}
          ${renderVendorBatchSection({ rows: batchRows, discipline: 'mechanical', shared: { ...shared, subCategory: subVal, material: matVal, category: catVal }, esc, icon })}
          ${itemNoteField}
          ${imageField}
        </div>${submitFoot}</form>`;
    }
    return `${openForm('mechanical', 'standard')}${modeBar}
      <div class="fields">
        ${field('标准件 / 耗材子类', datalistInput('subCategory', 'dl-mech-std-type', stdMechanicalTypes, subVal, '例如：紧固件、轴承、铝型材', esc))}
        ${field('采购渠道 / 厂商', datalistInput('vendor', 'dl-mech-std-vendor', stdMechanicalVendors, vendorVal, '例如：怡合达、米思米、立创、淘宝', esc))}
        ${field('物料名称', `<input name="name" value="${esc(item ? it.name : (shared.name ?? ''))}" maxlength="200" placeholder="例如：12.9级内六角圆柱头螺钉 / 深沟球轴承" required>`, true)}
        ${field('规格尺寸 / 型号', `<input name="spec" value="${esc(item ? it.spec : (shared.spec ?? ''))}" maxlength="500" placeholder="例如：DIN912 M3×12 / 6704ZZ（20×27×4mm）" required>`, true)}
        ${field('材质 / 强度等级（选填）', `<input name="material" value="${esc(matVal)}" maxlength="200" placeholder="例如：304不锈钢 / 12.9级合金钢 / 6063铝">`)}
        ${field('采购类别', `<select name="category">${['标准件', '铝方管', '板材', '碳纤维', '玻璃纤维', '其他'].map(c => option(c, c, catVal)).join('')}</select>`)}
        ${field('数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(item ? (it.quantity ?? 10) : (shared.quantity || 10))}" required>`)}
        ${field('单位', datalistInput('unit', 'dl-mech-units', ['颗', '个', '件', '盒', '包', '套', '根', '米'], unitVal, '颗 / 个 / 套', esc, true))}
        ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceVal)}" placeholder="可留空待核价">`)}
        ${field('购买链接（选填）', `<input name="url" type="url" value="${esc(urlVal)}" maxlength="2048" placeholder="https://…">`)}
        ${itemNoteField}
        ${imageField}
      </div>${submitFoot}</form>`;
  }

  if (discipline === 'hardware' && mode === 'pcb') {
    const activeGerber = gerberState?.targetKey === (it._key || '') ? gerberState : null;
    const removed = activeGerber?.removed === true;
    const fileLabel = activeGerber?.uploading ? '正在上传 Gerber 压缩包…'
      : (activeGerber?.name || (!removed && (it.archiveFileName || (it.archiveFileId ? '已保存 Gerber 压缩包' : ''))) || '尚未上传 Gerber (.zip)');
    return `${openForm('hardware', 'pcb')}
      <div class="fields">
        ${field('制板厂商', datalistInput('vendor', 'dl-pcb-vendor', pcbVendors, it.vendor || '嘉立创 PCB', '例如：嘉立创 PCB', esc, true))}
        ${field('PCB 名称与版本号', `<input name="name" value="${esc(it.name)}" maxlength="200" placeholder="例如：步兵云台分电板 v2.1" required>`)}
        ${field('板子层数', `<select name="layers">${pcbLayers.map(v => option(v, v, meta.layers || '2 层板')).join('')}</select>`)}
        ${field('板材类型', datalistInput('material', 'dl-pcb-mat', pcbMaterials, it.material || 'FR-4 玻纤板', 'FR-4 玻纤板', esc))}
        ${field('板厚', datalistInput('thicknessMm', 'dl-pcb-thick', pcbThicknesses, meta.thicknessMm || '1.6 mm', '1.6 mm', esc))}
        ${field('外层铜厚', `<select name="copperOz">${pcbCoppers.map(v => option(v, v, meta.copperOz || '1 oz')).join('')}</select>`)}
        ${field('阻焊颜色（油墨）', datalistInput('solderMask', 'dl-pcb-mask', pcbMasks, meta.solderMask || '绿色', '绿色 / 哑光黑 / 蓝色', esc))}
        ${field('焊盘喷镀工艺', datalistInput('finish', 'dl-pcb-finish', pcbFinishes, meta.finish || '无铅喷锡', '沉金 / 喷锡', esc))}
        ${field('单片外形尺寸（mm）', `<input name="boardSizeMm" value="${esc(meta.boardSizeMm)}" maxlength="80" placeholder="例如：65 × 45 mm">`)}
        ${field('SMT 贴片 / 钢网需求', datalistInput('smt', 'dl-pcb-smt', pcbSmtOptions, meta.smt || '仅 PCB 裸板打样', '仅裸板 / 含钢网 / SMT贴片', esc))}
        ${field('上传 Gerber 制板文件（.zip）', `<div class="pc-file-box"><input id="pick-gerber" type="file" accept=".zip"><div class="subline" id="gerber-file-status">${icon('file')}<span>${esc(fileLabel)}</span>${(activeGerber?.fileId || (!removed && it.archiveFileId)) ? '<button type="button" class="text-btn" data-do="remove-gerber">移除附件</button>' : ''}</div></div>`, true)}
        ${field('打样数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(it.quantity ?? 5)}" required>`)}
        ${field('单位', datalistInput('unit', 'dl-pcb-unit', ['片', '款', '套', '拼板'], it.unit || '片', '片 / 套', esc, true))}
        ${field('预估总价或单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceInput(it.unitPriceCents))}" placeholder="可留空待核价">`)}
        ${field('参考链接（选填）', `<input name="url" type="url" value="${esc(it.url)}" maxlength="2048" placeholder="https://…">`)}
        ${field('特殊制板 / 贴片备注（选填）', `<textarea name="notesSpec" rows="2" maxlength="300" placeholder="例如：阻抗控制、拼板 V-Cut 要求、半孔工艺、指定贴片位号等（最多 300 字）">${esc(meta.notesSpec ?? '')}</textarea>`, true)}
        ${itemNoteField}
        ${imageField}
      </div>${submitFoot}</form>`;
  }

  if (discipline === 'hardware') {
    const fallbackNote = !meta.package ? it.spec : String(it.spec || '').split('\n').filter(line => !/^(?:封装|立创编号|品牌|位号)：/.test(line.trim())).join(' ').slice(0, 300);
    return `${openForm('hardware', 'component')}
      <div class="fields">
        ${field('元器件分类', datalistInput('subCategory', 'dl-comp-type', componentSubTypes, meta.subCategory || '', '例如：MCU、贴片阻容、连接器', esc))}
        ${field('采购渠道', datalistInput('vendor', 'dl-comp-vendor', componentVendors, it.vendor || '立创商城', '立创商城 / 淘宝 / 云汉', esc))}
        ${field('器件名称 / 型号参数', `<input name="name" value="${esc(it.name)}" maxlength="200" placeholder="例如：STM32G474RET6 或 贴片电阻 10kΩ ±1% 1/10W" required>`, true)}
        ${field('封装（Footprint）', datalistInput('package', 'dl-comp-pkg', componentPackages, meta.package || '', '例如：0603 / LQFP-64 / QFN-32 / GH1.25', esc, true))}
        ${field('立创商城编号（选填）', `<input name="lcscCode" value="${esc(meta.lcscCode)}" maxlength="40" placeholder="例如：C83439">`)}
        ${field('品牌 / 原厂型号（选填）', `<input name="brand" value="${esc(meta.brand)}" maxlength="120" placeholder="例如：ST / TI / 国巨(YAGEO) / 村田">`)}
        ${field('补充规格或位号说明（选填）', `<input name="notesSpec" value="${esc(meta.notesSpec ?? fallbackNote)}" maxlength="300" placeholder="例如：耐压 50V / 对应原理图 U1,U2（最多 300 字）">`)}
        ${field('数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(it.quantity ?? 10)}" required>`)}
        ${field('单位', datalistInput('unit', 'dl-comp-unit', ['个', '片', '盘', '包', '编带', '套'], it.unit || '个', '个 / 盘 / 包', esc, true))}
        ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceInput(it.unitPriceCents))}" placeholder="可留空待核价">`)}
        ${field('商品链接（选填）', `<input name="url" type="url" value="${esc(it.url)}" maxlength="2048" placeholder="https://item.szlcsc.com/…">`)}
        ${itemNoteField}
        ${imageField}
      </div>${submitFoot}</form>`;
  }

  if (discipline === 'embedded') {
    const sharedTypeLabel = shared.embeddedType ? String(shared.embeddedType).split('|')[1] : '';
    const currentType = item ? (meta.subCategory || (itemCategory(it) === '线材' ? '硅胶线 / 端子连接线' : '开发板 / 核心板')) : (sharedTypeLabel || '开发板 / 核心板');
    const cleanEmbeddedSpec = item ? stripSubPrefix(it.spec, embeddedSubTypes) : (shared.spec ?? '');
    const vendorVal = item ? (it.vendor || '') : (shared.vendor ?? '');
    const unitVal = item ? (it.unit || '块') : (shared.unit || '块');
    const priceVal = item ? priceInput(it.unitPriceCents) : (shared.price ?? '');
    const urlVal = item ? (it.url || '') : (shared.url ?? '');
    if (isBatch) {
      return `${openForm('embedded', 'simple')}${modeBar}
        <div class="fields">
          <div class="field full"><span>电控常用分类（整批共用）</span><div class="pc-chip-group">
            ${embeddedSubTypes.map(([cat, label]) => `<label class="pc-chip"><input type="radio" name="embeddedType" value="${esc(cat + '|' + label)}"${currentType === label ? ' checked' : ''}><span>${esc(label)}</span></label>`).join('')}
          </div></div>
          ${field('购买渠道 / 店铺（整批共用）', datalistInput('vendor', 'dl-emb-vendor', embeddedVendors, vendorVal, '淘宝 / 京东 / 大疆 / 达妙', esc))}
          ${field('默认单位', datalistInput('unit', 'dl-emb-unit', ['块', '个', '根', '条', '米', '卷', '套', '包'], unitVal, '块 / 根 / 米 / 套', esc, true))}
          ${field('默认预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceVal)}" placeholder="可留空待核价（单行可覆盖）">`)}
          ${field('购买链接（选填，整批共用）', `<input name="url" type="url" value="${esc(urlVal)}" maxlength="2048" placeholder="https://…">`, true)}
          ${renderVendorBatchSection({ rows: batchRows, discipline: 'embedded', shared, esc, icon })}
          ${itemNoteField}
          ${imageField}
        </div>${submitFoot}</form>`;
    }
    return `${openForm('embedded', 'simple')}${modeBar}
      <div class="fields">
        <div class="field full"><span>电控常用分类</span><div class="pc-chip-group">
          ${embeddedSubTypes.map(([cat, label]) => `<label class="pc-chip"><input type="radio" name="embeddedType" value="${esc(cat + '|' + label)}"${currentType === label ? ' checked' : ''}><span>${esc(label)}</span></label>`).join('')}
        </div></div>
        ${field('物料名称', `<input name="name" value="${esc(item ? it.name : (shared.name ?? ''))}" maxlength="200" placeholder="例如：达妙 DM-MC02 开发板 / 16AWG 特软硅胶线 / GH1.25 4P双头线" required>`, true)}
        ${field('规格型号 / 长度线规', `<input name="spec" value="${esc(cleanEmbeddedSpec)}" maxlength="500" placeholder="例如：红黑各5米 / 20cm 同向带锁扣 / 24V转5V模块">`, true)}
        ${field('数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(item ? (it.quantity ?? 1) : (shared.quantity || 1))}" required>`)}
        ${field('单位', datalistInput('unit', 'dl-emb-unit', ['块', '个', '根', '条', '米', '卷', '套', '包'], unitVal, '块 / 根 / 米 / 套', esc, true))}
        ${field('购买渠道 / 店铺（选填）', datalistInput('vendor', 'dl-emb-vendor', embeddedVendors, vendorVal, '淘宝 / 京东 / 大疆 / 达妙', esc))}
        ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceVal)}" placeholder="可留空待核价">`)}
        ${field('购买链接（选填）', `<input name="url" type="url" value="${esc(urlVal)}" maxlength="2048" placeholder="https://…">`, true)}
        ${itemNoteField}
        ${imageField}
      </div>${submitFoot}</form>`;
  }

  if (discipline === 'publicity') {
    const sharedTypeLabel = shared.publicityType ? String(shared.publicityType).split('|')[1] : '';
    const currentType = item ? (meta.subCategory || '海报 / 展架 / 横幅贴纸') : (sharedTypeLabel || '海报 / 展架 / 横幅贴纸');
    const cleanPublicitySpec = item ? stripSubPrefix(it.spec, publicitySubTypes) : (shared.spec ?? '');
    const vendorVal = item ? (it.vendor || '') : (shared.vendor ?? '');
    const unitVal = item ? (it.unit || '件') : (shared.unit || '件');
    const priceVal = item ? priceInput(it.unitPriceCents) : (shared.price ?? '');
    const urlVal = item ? (it.url || '') : (shared.url ?? '');
    if (isBatch) {
      return `${openForm('publicity', 'simple')}${modeBar}
        <div class="fields">
          <div class="field full"><span>宣运常用分类（整批共用）</span><div class="pc-chip-group">
            ${publicitySubTypes.map(([cat, label]) => `<label class="pc-chip"><input type="radio" name="publicityType" value="${esc(cat + '|' + label)}"${currentType === label ? ' checked' : ''}><span>${esc(label)}</span></label>`).join('')}
          </div></div>
          ${field('采购渠道 / 店铺（整批共用）', datalistInput('vendor', 'dl-pub-vendor', publicityVendors, vendorVal, '图文快印店 / 淘宝 / 京东 / 拼多多', esc))}
          ${field('默认单位', datalistInput('unit', 'dl-pub-unit', ['件', '张', '套', '个', '条', '米', '批', '箱'], unitVal, '件 / 张 / 套 / 批', esc, true))}
          ${field('默认预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceVal)}" placeholder="可留空待核价（单行可覆盖）">`)}
          ${field('购买 / 参考链接（选填，整批共用）', `<input name="url" type="url" value="${esc(urlVal)}" maxlength="2048" placeholder="https://…">`, true)}
          ${renderVendorBatchSection({ rows: batchRows, discipline: 'publicity', shared, esc, icon })}
          ${itemNoteField}
          ${imageField}
        </div>${submitFoot}</form>`;
    }
    return `${openForm('publicity', 'simple')}${modeBar}
      <div class="fields">
        <div class="field full"><span>宣运常用分类</span><div class="pc-chip-group">
          ${publicitySubTypes.map(([cat, label]) => `<label class="pc-chip"><input type="radio" name="publicityType" value="${esc(cat + '|' + label)}"${currentType === label ? ' checked' : ''}><span>${esc(label)}</span></label>`).join('')}
        </div></div>
        ${field('物料名称', `<input name="name" value="${esc(item ? it.name : (shared.name ?? ''))}" maxlength="200" placeholder="例如：赛季招新易拉宝展架 / 战队文化衫定制 / 补光灯三脚架 / 车贴贴纸" required>`, true)}
        ${field('尺寸材质 / 定制工艺要求（选填）', `<input name="spec" value="${esc(cleanPublicitySpec)}" maxlength="500" placeholder="例如：80×180cm PP背胶加厚铝合金底座 / 260g重磅纯棉丝印双面 Logo">`, true)}
        ${field('数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(item ? (it.quantity ?? 1) : (shared.quantity || 1))}" required>`)}
        ${field('单位', datalistInput('unit', 'dl-pub-unit', ['件', '张', '套', '个', '条', '米', '批', '箱'], unitVal, '件 / 张 / 套 / 批', esc, true))}
        ${field('采购渠道 / 店铺（选填）', datalistInput('vendor', 'dl-pub-vendor', publicityVendors, vendorVal, '图文快印店 / 淘宝 / 京东 / 拼多多', esc))}
        ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceVal)}" placeholder="可留空待核价">`)}
        ${field('购买 / 参考链接（选填）', `<input name="url" type="url" value="${esc(urlVal)}" maxlength="2048" placeholder="https://…">`, true)}
        ${itemNoteField}
        ${imageField}
      </div>${submitFoot}</form>`;
  }

  // 算法组模式
  const algoCatVal = item ? itemCategory(it) : (shared.category || '开发板与模块');
  const algoVendorVal = item ? (it.vendor || '') : (shared.vendor ?? '');
  const algoUnitVal = item ? (it.unit || '个') : (shared.unit || '个');
  const algoPriceVal = item ? priceInput(it.unitPriceCents) : (shared.price ?? '');
  const algoUrlVal = item ? (it.url || '') : (shared.url ?? '');
  if (isBatch) {
    return `${openForm('algorithm', 'simple')}${modeBar}
      <div class="fields">
        ${field('采购类别（整批共用）', `<select name="category">${categories.map(c => option(c, c, algoCatVal)).join('')}</select>`)}
        ${field('购买渠道（整批共用）', `<input name="vendor" value="${esc(algoVendorVal)}" maxlength="120" placeholder="例如：京东自营 / 海康机器人官方店 / 淘宝">`)}
        ${field('默认单位', datalistInput('unit', 'dl-algo-unit', ['个', '台', '块', '根', '套', '张', '件'], algoUnitVal, '个 / 台 / 套', esc, true))}
        ${field('默认预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(algoPriceVal)}" placeholder="可留空待核价（单行可覆盖）">`)}
        ${field('购买链接（选填，整批共用）', `<input name="url" type="url" value="${esc(algoUrlVal)}" maxlength="2048" placeholder="https://…">`, true)}
        ${renderVendorBatchSection({ rows: batchRows, discipline: 'algorithm', shared, esc, icon })}
        ${itemNoteField}
        ${imageField}
      </div>${submitFoot}</form>`;
  }
  return `${openForm('algorithm', 'simple')}${modeBar}
    <div class="fields">
      ${field('物品名称', `<input name="name" value="${esc(item ? it.name : (shared.name ?? ''))}" maxlength="200" placeholder="例如：海康工业相机 / 8mm定焦镜头 / Livox 激光雷达 / USB3.0锁紧线 / 标定板" required>`, true)}
      ${field('型号或规格备注（选填）', `<input name="spec" value="${esc(item ? it.spec : (shared.spec ?? ''))}" maxlength="500" placeholder="例如：MV-CS016-10UC / C口 2/3英寸 / 长度 3米">`, true)}
      ${field('采购类别', `<select name="category">${categories.map(c => option(c, c, algoCatVal)).join('')}</select>`)}
      ${field('购买渠道（选填）', `<input name="vendor" value="${esc(algoVendorVal)}" maxlength="120" placeholder="例如：京东自营 / 海康机器人官方店 / 淘宝">`)}
      ${field('数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(item ? (it.quantity ?? 1) : (shared.quantity || 1))}" required>`)}
      ${field('单位', datalistInput('unit', 'dl-algo-unit', ['个', '台', '块', '根', '套', '张', '件'], algoUnitVal, '个 / 台 / 套', esc, true))}
      ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(algoPriceVal)}" placeholder="可留空待核价">`)}
      ${field('购买链接（选填）', `<input name="url" type="url" value="${esc(algoUrlVal)}" maxlength="2048" placeholder="https://…">`)}
      ${itemNoteField}
      ${imageField}
    </div>${submitFoot}</form>`;
}

function normalizeDimensionMm(raw, label) {
  const text = String(raw || '').trim();
  if (!text) throw new Error(`请填写原料的${label}（mm）。`);
  const cleaned = text.replace(/\s*mm$/i, '').trim();
  if (!/^\d+(?:\.\d{1,3})?$/.test(cleaned) || Number(cleaned) <= 0) {
    throw new Error(`原料的${label}请填写大于 0 的数字（单位 mm）。`);
  }
  return { raw: cleaned, formatted: `${cleaned} mm` };
}

export function buildDisciplineItem({ form, inputs, safeUrl, cents, original, gerberState, itemImages = null }) {
  const discipline = form.dataset.discipline;
  const mode = form.dataset.mode;
  const f = inputs(form);
  const url = safeUrl(f.url);
  if (f.url?.trim() && !url) throw new Error('请填写有效的 HTTP 或 HTTPS 购买链接。');
  const unit = (f.unit || '件').trim();
  const quantity = Number(f.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000000) throw new Error('数量须为 1～1000000 的正整数。');
  const unitPriceCents = cents((f.price || '').trim());
  const vendor = (f.vendor || '').trim();
  const note = (f.itemNote ?? '').trim();
  const rawImages = Array.isArray(itemImages) ? itemImages : (original?.images || []);
  if (rawImages.some(img => img.uploading)) throw new Error('参考图片正在上传，请稍候。');
  const images = rawImages.filter(img => img?.id).map(({ id, name: imgName, size, mimeType }) => ({ id, name: imgName || '参考图片', size, mimeType }));
  const imageFileIds = images.map(img => img.id);

  if (discipline === 'raw_material') {
    const rawShape = rawMaterialShapes.includes(f.rawShape) ? f.rawShape : '';
    if (!rawShape) throw new Error('请选择原料形状（板材或棒材）。');
    if (!vendor) throw new Error('请填写原料采购渠道。');
    const material = (f.material || '').trim();
    if (!material) throw new Error('请填写原料材料（例如：铝合金 6061）。');
    if (!unit) throw new Error('请填写数量单位。');
    const len = normalizeDimensionMm(f.lengthMm, '长');
    const wid = normalizeDimensionMm(f.widthMm, '宽');
    const hgt = normalizeDimensionMm(f.heightMm, '高');
    const notesSpec = (f.notesSpec || '').trim();
    const dimCompact = `${len.raw}×${wid.raw}×${hgt.raw}mm`;
    const generatedName = `${material} ${rawShape} ${dimCompact}`;
    const prevStrip = val => String(val || '').replace(/\s*mm$/i, '').trim();
    const prevGeneratedName = original?.meta?.subType === 'raw_material'
      ? `${original.material || ''} ${original.meta.rawShape || ''} ${prevStrip(original.meta.lengthMm)}×${prevStrip(original.meta.widthMm)}×${prevStrip(original.meta.heightMm)}mm`.trim()
      : '';
    const rawNameInput = (f.name || '').trim();
    const usedAutoName = !rawNameInput || (prevGeneratedName && rawNameInput === prevGeneratedName);
    const name = usedAutoName ? generatedName : rawNameInput;
    const meta = {
      ...(original?.meta || {}),
      subType: 'raw_material',
      rawShape,
      lengthMm: len.formatted,
      widthMm: wid.formatted,
      heightMm: hgt.formatted,
      notesSpec,
    };
    const specParts = [
      `形状：${rawShape}`,
      `尺寸：长 ${len.formatted} × 宽 ${wid.formatted} × 高 ${hgt.formatted}`,
      notesSpec,
    ].filter(Boolean);
    return {
      ...original,
      kind: 'standard',
      discipline: 'raw_material',
      category: '原料',
      vendor,
      name,
      spec: specParts.join(' · '),
      note,
      material,
      process: rawShape,
      quantity,
      unit,
      unitPriceCents,
      url,
      images,
      imageFileIds,
      meta,
    };
  }

  const name = (f.name || '').trim();
  if (!name || !unit) throw new Error('请填写物料名称和单位。');

  if (discipline === 'hardware' && mode === 'pcb') {
    const activeGerber = gerberState?.targetKey === (original?._key || '') ? gerberState : null;
    if (activeGerber?.uploading) throw new Error('Gerber 压缩包正在上传，请稍候。');
    const archiveFileId = activeGerber?.removed ? null : (activeGerber?.fileId ?? original?.archiveFileId ?? null);
    const archiveFileName = activeGerber?.removed ? '' : (activeGerber?.name ?? original?.archiveFileName ?? '');
    const meta = {
      ...(original?.meta || {}),
      subType: 'pcb',
      layers: f.layers || '2 层板',
      thicknessMm: (f.thicknessMm || '').trim(),
      copperOz: f.copperOz || '1 oz',
      solderMask: (f.solderMask || '').trim(),
      finish: (f.finish || '').trim(),
      boardSizeMm: (f.boardSizeMm || '').trim(),
      smt: (f.smt || '').trim(),
      notesSpec: (f.notesSpec || '').trim(),
    };
    const specParts = [
      meta.layers,
      meta.thicknessMm ? `板厚 ${meta.thicknessMm}` : '',
      meta.copperOz ? `铜厚 ${meta.copperOz}` : '',
      meta.solderMask ? `${meta.solderMask}阻焊` : '',
      meta.finish,
      meta.boardSizeMm ? `尺寸 ${meta.boardSizeMm}` : '',
      meta.smt,
      meta.notesSpec,
    ].filter(Boolean);
    return {
      ...original,
      kind: 'standard',
      discipline: 'hardware',
      category: 'PCB打样',
      vendor,
      name,
      spec: specParts.join(' · '),
      note,
      material: (f.material || 'FR-4 玻纤板').trim(),
      process: [meta.layers, meta.finish, meta.smt].filter(Boolean).join(' / '),
      quantity,
      unit,
      unitPriceCents,
      url,
      archiveFileId,
      archiveFileName,
      images,
      imageFileIds,
      meta,
    };
  }

  if (discipline === 'hardware' && mode === 'component') {
    const pkg = (f.package || '').trim();
    if (!pkg) throw new Error('请填写元器件封装（如 0603、LQFP-64、直插等）。');
    const meta = {
      ...(original?.meta || {}),
      subType: 'component',
      subCategory: (f.subCategory || '').trim(),
      package: pkg,
      lcscCode: (f.lcscCode || '').trim(),
      brand: (f.brand || '').trim(),
      notesSpec: (f.notesSpec || '').trim(),
    };
    const specParts = [
      `封装：${pkg}`,
      meta.lcscCode ? `立创编号：${meta.lcscCode}` : '',
      meta.brand ? `品牌：${meta.brand}` : '',
      meta.designator ? `位号：${meta.designator}` : '',
      meta.subCategory,
      meta.notesSpec,
    ].filter(Boolean);
    return {
      ...original,
      kind: 'standard',
      discipline: 'hardware',
      category: '电子元器件',
      vendor,
      name,
      spec: specParts.join(' · '),
      note,
      material: '',
      process: '',
      quantity,
      unit,
      unitPriceCents,
      url,
      images,
      imageFileIds,
      meta,
    };
  }

  if (discipline === 'embedded') {
    const [cat = '开发板与模块', subLabel = ''] = String(f.embeddedType || '开发板与模块|开发板 / 核心板').split('|');
    const rawSpec = stripSubPrefix(f.spec, embeddedSubTypes);
    return {
      ...original,
      kind: 'standard',
      discipline: 'embedded',
      category: cat,
      vendor,
      name,
      spec: [subLabel && !rawSpec.includes(subLabel) ? `[${subLabel}]` : '', rawSpec].filter(Boolean).join(' '),
      note,
      material: '',
      process: '',
      quantity,
      unit,
      unitPriceCents,
      url,
      images,
      imageFileIds,
      meta: { ...(original?.meta || {}), subCategory: subLabel },
    };
  }

  if (discipline === 'mechanical') {
    const subCategory = (f.subCategory || '').trim();
    const rawSpec = (f.spec || '').trim();
    return {
      ...original,
      kind: original?.kind || 'standard',
      discipline: 'mechanical',
      category: f.category || '标准件',
      vendor,
      name,
      spec: [subCategory && !rawSpec.includes(subCategory) ? `[${subCategory}]` : '', rawSpec].filter(Boolean).join(' '),
      note,
      material: (f.material || '').trim(),
      process: original?.process || '',
      quantity,
      unit,
      unitPriceCents,
      url,
      images,
      imageFileIds,
      meta: { ...(original?.meta || {}), subCategory },
    };
  }

  if (discipline === 'publicity') {
    const [cat = '宣传物料', subLabel = ''] = String(f.publicityType || '宣传物料|海报 / 展架 / 横幅贴纸').split('|');
    const rawSpec = stripSubPrefix(f.spec, publicitySubTypes);
    return {
      ...original,
      kind: 'standard',
      discipline: 'publicity',
      category: cat,
      vendor,
      name,
      spec: [subLabel && !rawSpec.includes(subLabel) ? `[${subLabel}]` : '', rawSpec].filter(Boolean).join(' '),
      note,
      material: '',
      process: '',
      quantity,
      unit,
      unitPriceCents,
      url,
      images,
      imageFileIds,
      meta: { ...(original?.meta || {}), subCategory: subLabel },
    };
  }

  return {
    ...original,
    kind: original?.kind || 'standard',
    discipline: 'algorithm',
    category: f.category || '开发板与模块',
    vendor,
    name,
    spec: (f.spec || '').trim(),
    note,
    material: '',
    process: '',
    quantity,
    unit,
    unitPriceCents,
    url,
    images,
    imageFileIds,
    meta: { ...(original?.meta || {}) },
  };
}

export function buildVendorBatchItems({ form, inputs, rows = [], safeUrl, cents, itemImages = null }) {
  const discipline = form.dataset.discipline;
  const mode = form.dataset.mode;
  if (!supportsVendorBatch(discipline, mode)) throw new Error('当前采购类型不支持同商家多件批量录入。');
  const f = inputs(form);
  const url = safeUrl(f.url);
  if (f.url?.trim() && !url) throw new Error('请填写有效的 HTTP 或 HTTPS 购买链接。');
  const defaultUnit = (f.unit || '').trim() || (discipline === 'mechanical' ? '颗' : '件');
  const defaultPriceCents = cents((f.price || '').trim());
  const vendor = (f.vendor || '').trim();
  const note = (f.itemNote ?? '').trim();
  const rawImages = Array.isArray(itemImages) ? itemImages : [];
  if (rawImages.some(img => img.uploading)) throw new Error('参考图片正在上传，请稍候。');
  const images = rawImages.filter(img => img?.id).map(({ id, name: imgName, size, mimeType }) => ({ id, name: imgName || '参考图片', size, mimeType }));
  const imageFileIds = images.map(img => img.id);

  const built = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || {};
    if (isVendorBatchRowEmpty(row)) continue;
    const rowNo = i + 1;
    const name = String(row.name ?? '').trim();
    if (!name) throw new Error(`第 ${rowNo} 行缺少物品名称。`);
    if (name.length > 200) throw new Error(`第 ${rowNo} 行物品名称不能超过 200 字。`);
    const rawQty = String(row.quantity ?? '').trim();
    const quantity = rawQty === '' ? 1 : Number(rawQty);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000000) {
      throw new Error(`第 ${rowNo} 行「${name}」的数量须为 1～1000000 的正整数。`);
    }
    const unit = String(row.unit ?? '').trim() || defaultUnit;
    if (!unit) throw new Error(`第 ${rowNo} 行「${name}」缺少单位。`);
    const rawPrice = String(row.price ?? '').trim();
    let unitPriceCents = defaultPriceCents;
    if (rawPrice !== '') {
      try {
        unitPriceCents = cents(rawPrice);
      } catch (err) {
        throw new Error(`第 ${rowNo} 行「${name}」：${err.message}`);
      }
    }
    const rowSpec = String(row.spec ?? '').trim();
    const rowMaterial = String(row.material ?? '').trim();

    if (discipline === 'mechanical') {
      const subCategory = (f.subCategory || '').trim();
      const rawSpec = rowSpec || name;
      built.push({
        kind: 'standard',
        discipline: 'mechanical',
        category: f.category || '标准件',
        vendor,
        name,
        spec: [subCategory && !rawSpec.includes(subCategory) ? `[${subCategory}]` : '', rawSpec].filter(Boolean).join(' '),
        note,
        material: rowMaterial || (f.material || '').trim(),
        process: '',
        quantity,
        unit,
        unitPriceCents,
        url,
        images,
        imageFileIds,
        meta: { subCategory },
      });
    } else if (discipline === 'embedded') {
      const [cat = '开发板与模块', subLabel = ''] = String(f.embeddedType || '开发板与模块|开发板 / 核心板').split('|');
      const rawSpec = stripSubPrefix(rowSpec, embeddedSubTypes);
      built.push({
        kind: 'standard',
        discipline: 'embedded',
        category: cat,
        vendor,
        name,
        spec: [subLabel && !rawSpec.includes(subLabel) ? `[${subLabel}]` : '', rawSpec].filter(Boolean).join(' '),
        note,
        material: '',
        process: '',
        quantity,
        unit,
        unitPriceCents,
        url,
        images,
        imageFileIds,
        meta: { subCategory: subLabel },
      });
    } else if (discipline === 'publicity') {
      const [cat = '宣传物料', subLabel = ''] = String(f.publicityType || '宣传物料|海报 / 展架 / 横幅贴纸').split('|');
      const rawSpec = stripSubPrefix(rowSpec, publicitySubTypes);
      built.push({
        kind: 'standard',
        discipline: 'publicity',
        category: cat,
        vendor,
        name,
        spec: [subLabel && !rawSpec.includes(subLabel) ? `[${subLabel}]` : '', rawSpec].filter(Boolean).join(' '),
        note,
        material: '',
        process: '',
        quantity,
        unit,
        unitPriceCents,
        url,
        images,
        imageFileIds,
        meta: { subCategory: subLabel },
      });
    } else {
      built.push({
        kind: 'standard',
        discipline: 'algorithm',
        category: f.category || '开发板与模块',
        vendor,
        name,
        spec: rowSpec,
        note,
        material: '',
        process: '',
        quantity,
        unit,
        unitPriceCents,
        url,
        images,
        imageFileIds,
        meta: {},
      });
    }
  }

  if (!built.length) throw new Error('请至少填写一件物品的名称。');
  return built;
}

export function extractFormMatchQuery(form, inputs) {
  if (!form) return null;
  const f = inputs(form);
  const disc = form.dataset.discipline || '';
  const mode = form.dataset.mode || '';
  let name = (f.name || '').trim();
  let spec = (f.spec || '').trim();
  const material = (f.material || '').trim();
  const pkg = (f.package || '').trim();
  const lcscCode = (f.lcscCode || '').trim();
  let category = (f.category || '').trim();

  if (disc === 'raw_material') {
    category = '原料';
    const shape = (f.rawShape || '').trim();
    const strip = v => String(v || '').replace(/\s*mm$/i, '').trim();
    const l = strip(f.lengthMm), w = strip(f.widthMm), h = strip(f.heightMm);
    const dims = [l, w, h].filter(Boolean).join('×');
    if (!name && (material || dims)) {
      name = [material, shape, dims ? `${dims}mm` : ''].filter(Boolean).join(' ');
    }
    spec = [shape ? `形状：${shape}` : '', dims ? `尺寸：${dims}` : '', (f.notesSpec || '').trim()].filter(Boolean).join(' · ');
  } else if (disc === 'hardware' && mode === 'pcb') {
    category = 'PCB打样';
    spec = [f.layers || '', f.thicknessMm || '', f.boardSizeMm || '', f.notesSpec || ''].map(s => String(s).trim()).filter(Boolean).join(' · ');
  } else if (disc === 'hardware' && mode === 'component') {
    category = '电子元器件';
    spec = [pkg, lcscCode, f.brand || '', f.notesSpec || ''].map(s => String(s).trim()).filter(Boolean).join(' · ');
  }

  if (name.length < 2 && !lcscCode && spec.length < 3) return null;
  return {
    key: 'live',
    name,
    spec,
    category,
    material,
    package: pkg,
    lcscCode,
  };
}

export function resolveEditTarget(item) {
  if (!item) return { discipline: 'mechanical', mode: 'machining' };
  if (item.kind === 'machining') return { discipline: 'mechanical', mode: 'machining' };
  if (item.meta?.subType === 'raw_material' || itemCategory(item) === '原料' || item.discipline === 'raw_material') {
    return { discipline: 'raw_material', mode: 'simple' };
  }
  const disc = inferDiscipline(item) || 'algorithm';
  if (disc === 'hardware') {
    return { discipline: 'hardware', mode: item.meta?.subType === 'pcb' || itemCategory(item) === 'PCB打样' ? 'pcb' : 'component' };
  }
  if (disc === 'mechanical') return { discipline: 'mechanical', mode: 'standard' };
  return { discipline: disc, mode: 'simple' };
}
