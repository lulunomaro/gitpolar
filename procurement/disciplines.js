import { inferDiscipline, itemCategory } from './categories.js';
import { renderImageUploader } from './images.js';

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
];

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
  if (meta.subType === 'pcb' || itemCategory(item) === 'PCB打样') {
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

export function workflowBanner({ meta, canSubmitAny = false, ownTeams = [], esc, icon }) {
  const primaryTeam = ownTeams.length === 1 ? ownTeams[0] : null;
  const leadNames = primaryTeam ? (meta.leads.filter(l => l.teamId === primaryTeam.id).map(l => l.name).join('、') || '待指定组长') : '按所选目标车组路由';
  const chiefName = (meta.chiefs?.length ? meta.chiefs.map(c => c.name).join('、') : meta.chief?.name) || '待指定采购负责人';
  const step1Title = canSubmitAny ? '组长 / 管理员发起采购' : '组员提交本组采购';
  const step1Sub = canSubmitAny
    ? '可任意切换机械 / 硬件 / 电控 / 算法 / 宣运各组提单'
    : (ownTeams.length ? `仅限发起本人所属组（${ownTeams.map(t => t.name).join('、')}）采购` : '匹配所属组后可发起本组采购');
  return `<section class="pc-pipeline" aria-label="采购全链路总流程">
    <div class="pc-pipe-step current"><span class="pc-pipe-num">1</span><div><strong>${esc(step1Title)}</strong><small>${esc(step1Sub)}</small></div></div>
    <span class="pc-pipe-arrow" aria-hidden="true">→</span>
    <div class="pc-pipe-step"><span class="pc-pipe-num">2</span><div><strong>组长审批</strong><small>${esc(!canSubmitAny && primaryTeam ? `${primaryTeam.name} · ${leadNames}` : '转交目标车组组长初审')}</small></div></div>
    <span class="pc-pipe-arrow" aria-hidden="true">→</span>
    <div class="pc-pipe-step"><span class="pc-pipe-num">3</span><div><strong>采购审批</strong><small>总负责人：${esc(chiefName)}</small></div></div>
    <span class="pc-pipe-arrow" aria-hidden="true">→</span>
    <div class="pc-pipe-step"><span class="pc-pipe-num">4</span><div><strong>订单与菜鸟物流</strong><small>${icon('truck')} 已下单 → 待发货 → 已发货 → 运输中 → 到货(取件码)</small></div></div>
    <span class="pc-pipe-arrow" aria-hidden="true">→</span>
    <div class="pc-pipe-step"><span class="pc-pipe-num">5</span><div><strong>拍照入库</strong><small>${icon('stock')} 凭取件码领件后在「入库管理」拍照核验</small></div></div>
  </section>`;
}

export function renderDisciplineHeader({ activeDiscipline, activeMode, allowedIds = null, esc, icon }) {
  const allowSet = allowedIds ? new Set(allowedIds) : null;
  const cards = disciplines.map(d => {
    const allowed = !allowSet || allowSet.has(d.id);
    const current = allowed && d.id === activeDiscipline;
    return `<button type="button" class="pc-disc-card${current ? ' active' : ''}${allowed ? '' : ' is-locked'}" data-disc="${d.id}" aria-pressed="${current}"${allowed ? '' : ' disabled title="组员仅可发起本组采购；跨组采购请由组长或管理员发起"'}>
      <div class="pc-disc-title">${icon(d.glyph)}<strong>${esc(d.title)}</strong>${allowed ? '' : '<span class="badge pc-lock-pill">仅本组</span>'}</div>
      <p>${esc(d.summary)}</p>
    </button>`;
  }).join('');
  const selected = disciplines.find(d => d.id === activeDiscipline) || disciplines[0];
  const subBar = selected.modes.length ? `<div class="pc-submodes" role="tablist" aria-label="${esc(selected.title)}细分类型">
    ${selected.modes.map(([mode, label]) => `<button type="button" class="btn${activeMode === mode ? ' primary' : ''}" data-disc-mode="${mode}" aria-pressed="${activeMode === mode}">${esc(label)}</button>`).join('')}
  </div>` : `<div class="pc-submodes"><span class="muted">填写下方精简信息加入右侧采购单，即可一键提交组长审批；如需整表粘贴或导入 Excel 也可点</span> <a class="btn compact" href="#import">${icon('upload')}表格批量导入</a></div>`;
  return `<div class="pc-disc-grid">${cards}</div>${subBar}`;
}

function datalistInput(name, id, values, current, placeholder, esc, required = false) {
  return `<input name="${name}" list="${id}" maxlength="160" value="${esc(current)}" placeholder="${esc(placeholder)}"${required ? ' required' : ''}>` +
    `<datalist id="${id}">${values.map(v => `<option value="${esc(v)}"></option>`).join('')}</datalist>`;
}

export const implicitSubmitGuard = '<button type="submit" disabled hidden tabindex="-1" aria-hidden="true" data-implicit-submit></button>';

export function renderDisciplineForm({
  discipline, mode, item, gerberState, itemImages = null,
  fileUrl = id => `/api/procurement/files/${encodeURIComponent(id)}`,
  esc, icon, field, option, priceInput, categories,
}) {
  const it = item || {}, meta = it.meta || {};
  const keyAttr = esc(it._key || '');
  const openForm = (disc, formMode) => `<form id="discipline-form" data-discipline="${disc}" data-mode="${formMode}" data-key="${keyAttr}">${implicitSubmitGuard}`;
  const currentImages = Array.isArray(itemImages) ? itemImages : (it.images || []);
  const itemNoteField = field(
    '单件备注（选填）',
    `<textarea name="itemNote" rows="2" maxlength="1000" placeholder="例如：此件用途 / 送到几号工位 / 颜色型号特殊要求 / 与哪件配套">${esc(it.note)}</textarea>`,
    true
  );
  const imageField = `<div class="field full" id="item-images-slot">${renderImageUploader({
    scope: 'item',
    images: currentImages,
    esc,
    icon,
    fileUrl,
  })}</div>`;
  const submitFoot = `<div class="form-foot">
    <small>可连续添加多项不同物料，统一在右侧提交给本组组长。</small>
    <div class="buttons">
      <button type="submit" class="btn primary" name="after" value="stay">${icon('plus')}${item ? '保存修改' : '加入本次采购单'}</button>
    </div>
  </div>`;

  if (discipline === 'mechanical') {
    return `${openForm('mechanical', 'standard')}
      <div class="fields">
        ${field('标准件 / 耗材子类', datalistInput('subCategory', 'dl-mech-std-type', stdMechanicalTypes, meta.subCategory || '', '例如：紧固件、轴承、铝型材', esc))}
        ${field('采购渠道 / 厂商', datalistInput('vendor', 'dl-mech-std-vendor', stdMechanicalVendors, it.vendor || '', '例如：怡合达、米思米、立创、淘宝', esc))}
        ${field('物料名称', `<input name="name" value="${esc(it.name)}" maxlength="200" placeholder="例如：12.9级内六角圆柱头螺钉 / 深沟球轴承" required>`, true)}
        ${field('规格尺寸 / 型号', `<input name="spec" value="${esc(it.spec)}" maxlength="500" placeholder="例如：DIN912 M3×12 / 6704ZZ（20×27×4mm）" required>`, true)}
        ${field('材质 / 强度等级（选填）', `<input name="material" value="${esc(it.material)}" maxlength="200" placeholder="例如：304不锈钢 / 12.9级合金钢 / 6063铝">`)}
        ${field('采购类别', `<select name="category">${['标准件', '铝方管', '板材', '碳纤维', '玻璃纤维', '其他'].map(c => option(c, c, item ? itemCategory(it) : '标准件')).join('')}</select>`)}
        ${field('数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(it.quantity ?? 10)}" required>`)}
        ${field('单位', datalistInput('unit', 'dl-mech-units', ['颗', '个', '件', '盒', '包', '套', '根', '米'], it.unit || '颗', '颗 / 个 / 套', esc, true))}
        ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceInput(it.unitPriceCents))}" placeholder="可留空待核价">`)}
        ${field('购买链接（选填）', `<input name="url" type="url" value="${esc(it.url)}" maxlength="2048" placeholder="https://…">`)}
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
        ${field('上传 Gerber 制板文件（.zip）', `<div class="pc-file-box"><input id="pick-gerber" type="file" accept=".zip"><div class="subline" id="gerber-file-status">${icon('file')}<span>${esc(fileLabel)}</span>${(activeGerber?.fileId || (!removed && it.archiveFileId)) ? '<button type="button" class="text-btn" data-do="remove-gerber">移除附件</button>' : ''}</div></div>`, true, '请上传从嘉立创EDA / Altium / KiCad 导出的未加密 Gerber .zip 压缩包（最大 64 MiB，自动存机械盘）。')}
        ${field('打样数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(it.quantity ?? 5)}" required>`)}
        ${field('单位', datalistInput('unit', 'dl-pcb-unit', ['片', '款', '套', '拼板'], it.unit || '片', '片 / 套', esc, true))}
        ${field('预估总价或单价（元，按单位计）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceInput(it.unitPriceCents))}" placeholder="可留空待核价">`)}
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
    const currentType = meta.subCategory || (itemCategory(it) === '线材' ? '硅胶线 / 端子连接线' : '开发板 / 核心板');
    const cleanEmbeddedSpec = stripSubPrefix(it.spec, embeddedSubTypes);
    return `${openForm('embedded', 'simple')}
      <div class="fields">
        <div class="field full"><span>电控常用分类</span><div class="pc-chip-group">
          ${embeddedSubTypes.map(([cat, label]) => `<label class="pc-chip"><input type="radio" name="embeddedType" value="${esc(cat + '|' + label)}"${currentType === label ? ' checked' : ''}><span>${esc(label)}</span></label>`).join('')}
        </div></div>
        ${field('物料名称', `<input name="name" value="${esc(it.name)}" maxlength="200" placeholder="例如：达妙 DM-MC02 开发板 / 16AWG 特软硅胶线 / GH1.25 4P双头线" required>`, true)}
        ${field('规格型号 / 长度线规', `<input name="spec" value="${esc(cleanEmbeddedSpec)}" maxlength="500" placeholder="例如：红黑各5米 / 20cm 同向带锁扣 / 24V转5V模块">`, true)}
        ${field('数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(it.quantity ?? 1)}" required>`)}
        ${field('单位', datalistInput('unit', 'dl-emb-unit', ['块', '个', '根', '条', '米', '卷', '套', '包'], it.unit || '块', '块 / 根 / 米 / 套', esc, true))}
        ${field('购买渠道 / 店铺（选填）', datalistInput('vendor', 'dl-emb-vendor', embeddedVendors, it.vendor || '', '淘宝 / 京东 / 大疆 / 达妙', esc))}
        ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceInput(it.unitPriceCents))}" placeholder="可留空待核价">`)}
        ${field('购买链接（推荐填写，方便采购直接下单）', `<input name="url" type="url" value="${esc(it.url)}" maxlength="2048" placeholder="https://…">`, true)}
        ${itemNoteField}
        ${imageField}
      </div>${submitFoot}</form>`;
  }

  if (discipline === 'publicity') {
    const currentType = meta.subCategory || '海报 / 展架 / 横幅贴纸';
    const cleanPublicitySpec = stripSubPrefix(it.spec, publicitySubTypes);
    return `${openForm('publicity', 'simple')}
      <div class="fields">
        <div class="field full"><span>宣运常用分类</span><div class="pc-chip-group">
          ${publicitySubTypes.map(([cat, label]) => `<label class="pc-chip"><input type="radio" name="publicityType" value="${esc(cat + '|' + label)}"${currentType === label ? ' checked' : ''}><span>${esc(label)}</span></label>`).join('')}
        </div></div>
        ${field('物料名称', `<input name="name" value="${esc(it.name)}" maxlength="200" placeholder="例如：赛季招新易拉宝展架 / 战队文化衫定制 / 补光灯三脚架 / 车贴贴纸" required>`, true)}
        ${field('尺寸材质 / 定制工艺要求（选填）', `<input name="spec" value="${esc(cleanPublicitySpec)}" maxlength="500" placeholder="例如：80×180cm PP背胶加厚铝合金底座 / 260g重磅纯棉丝印双面 Logo">`, true)}
        ${field('数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(it.quantity ?? 1)}" required>`)}
        ${field('单位', datalistInput('unit', 'dl-pub-unit', ['件', '张', '套', '个', '条', '米', '批', '箱'], it.unit || '件', '件 / 张 / 套 / 批', esc, true))}
        ${field('采购渠道 / 店铺（选填）', datalistInput('vendor', 'dl-pub-vendor', publicityVendors, it.vendor || '', '图文快印店 / 淘宝 / 京东 / 拼多多', esc))}
        ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceInput(it.unitPriceCents))}" placeholder="可留空待核价">`)}
        ${field('购买 / 参考链接（选填）', `<input name="url" type="url" value="${esc(it.url)}" maxlength="2048" placeholder="https://…">`, true)}
        ${itemNoteField}
        ${imageField}
      </div>${submitFoot}</form>`;
  }

  // 算法组模式
  return `${openForm('algorithm', 'simple')}
    <div class="fields">
      ${field('物品名称', `<input name="name" value="${esc(it.name)}" maxlength="200" placeholder="例如：海康工业相机 / 8mm定焦镜头 / Livox 激光雷达 / USB3.0锁紧线 / 标定板" required>`, true)}
      ${field('型号或规格备注（选填）', `<input name="spec" value="${esc(it.spec)}" maxlength="500" placeholder="例如：MV-CS016-10UC / C口 2/3英寸 / 长度 3米">`, true)}
      ${field('采购类别', `<select name="category">${categories.map(c => option(c, c, item ? itemCategory(it) : '开发板与模块')).join('')}</select>`)}
      ${field('购买渠道（选填）', `<input name="vendor" value="${esc(it.vendor)}" maxlength="120" placeholder="例如：京东自营 / 海康机器人官方店 / 淘宝">`)}
      ${field('数量', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(it.quantity ?? 1)}" required>`)}
      ${field('单位', datalistInput('unit', 'dl-algo-unit', ['个', '台', '块', '根', '套', '张', '件'], it.unit || '个', '个 / 台 / 套', esc, true))}
      ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" value="${esc(priceInput(it.unitPriceCents))}" placeholder="可留空待核价">`)}
      ${field('购买链接（选填）', `<input name="url" type="url" value="${esc(it.url)}" maxlength="2048" placeholder="https://…">`)}
      ${itemNoteField}
      ${imageField}
    </div>${submitFoot}</form>`;
}

export function buildDisciplineItem({ form, inputs, safeUrl, cents, original, gerberState, itemImages = null }) {
  const discipline = form.dataset.discipline;
  const mode = form.dataset.mode;
  const f = inputs(form);
  const url = safeUrl(f.url);
  if (f.url?.trim() && !url) throw new Error('请填写有效的 HTTP 或 HTTPS 购买链接。');
  const name = (f.name || '').trim();
  const unit = (f.unit || '件').trim();
  if (!name || !unit) throw new Error('请填写物料名称和单位。');
  const quantity = Number(f.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000000) throw new Error('数量须为 1～1000000 的正整数。');
  const unitPriceCents = cents((f.price || '').trim());
  const vendor = (f.vendor || '').trim();
  const note = (f.itemNote ?? '').trim();
  const rawImages = Array.isArray(itemImages) ? itemImages : (original?.images || []);
  if (rawImages.some(img => img.uploading)) throw new Error('参考图片正在上传，请稍候。');
  const images = rawImages.filter(img => img?.id).map(({ id, name: imgName, size, mimeType }) => ({ id, name: imgName || '参考图片', size, mimeType }));
  const imageFileIds = images.map(img => img.id);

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

export function resolveEditTarget(item) {
  if (!item) return { discipline: 'mechanical', mode: 'machining' };
  if (item.kind === 'machining') return { discipline: 'mechanical', mode: 'machining' };
  const disc = inferDiscipline(item) || 'algorithm';
  if (disc === 'hardware') {
    return { discipline: 'hardware', mode: item.meta?.subType === 'pcb' || itemCategory(item) === 'PCB打样' ? 'pcb' : 'component' };
  }
  if (disc === 'mechanical') return { discipline: 'mechanical', mode: 'standard' };
  return { discipline: disc, mode: 'simple' };
}
