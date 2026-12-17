import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './categories.js' && context.parentURL?.includes('/procurement/')) {
      return nextResolve('../backend/procurement-categories.mjs', context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  fixScrewGradeTo129,
  inspectScrewGrade,
  parseVendorBatchLines,
  summarizeScrewGrades,
} = await import('../procurement/screw-grade.js');

const {
  buildVendorBatchItems,
  implicitSubmitGuard,
  renderDisciplineForm,
  supportsVendorBatch,
} = await import('../procurement/disciplines.js');

const { categories: procurementCategories } = await import('../backend/procurement-categories.mjs');

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const field = (label, control) => `<label><span>${label}</span>${control}</label>`;
const option = (value, text, cur) => `<option value="${esc(value)}"${String(value) === String(cur) ? ' selected' : ''}>${esc(text)}</option>`;
const cents = v => {
  if (!v) return 0;
  if (!/^\d+(?:\.\d{1,2})?$/.test(v)) throw new Error('单价格式错误');
  const [w, f = ''] = v.split('.');
  return Number(w) * 100 + Number(f.padEnd(2, '0'));
};
const safeUrl = v => {
  try {
    if (!v) return '';
    const u = new URL(v);
    return ['http:', 'https:'].includes(u.protocol) ? u.href : '';
  } catch {
    return '';
  }
};

test('inspectScrewGrade detects 12.9, missing, comma typo, and non-12.9 screws accurately', () => {
  const okCases = [
    { name: 'M3*8全牙(200个)', spec: '[紧固件（螺钉/螺母/垫圈）] M3*8全牙(200个)', material: '12.9', discipline: 'mechanical', meta: { subCategory: '紧固件（螺钉/螺母/垫圈）' } },
    { name: '12.9级沉头内六角螺丝 M4*12', discipline: 'mechanical' },
    { name: 'DIN912 M3×12', material: '12.9级合金钢', discipline: 'mechanical' },
    { name: 'M3*10 杯头螺丝 12.9级发黑碳钢', discipline: 'mechanical' },
    { name: 'M3*8 内六角螺钉（配304防松螺母）', material: '12.9级', discipline: 'mechanical' },
    { name: 'M2.5*6 平端紧定', spec: '12.9', discipline: 'mechanical' },
  ];
  for (const item of okCases) {
    const res = inspectScrewGrade(item);
    assert.equal(res.isScrew, true, `expected screw: ${item.name}`);
    assert.equal(res.status, 'ok_12_9', `expected ok_12_9 for ${item.name}, got ${res.status}`);
  }

  const missingCases = [
    { name: 'M4*75螺丝', spec: '[紧固件（螺钉/螺母/垫圈）] M4*75螺丝', material: '', discipline: 'mechanical', meta: { subCategory: '紧固件（螺钉/螺母/垫圈）' } },
    { name: 'M3*13【100个】全牙', spec: '[紧固件（螺钉/螺母/垫圈）] M3*13【100个】全牙', material: '', discipline: 'mechanical', meta: { subCategory: '紧固件（螺钉/螺母/垫圈）' } },
    { name: 'M3*10', discipline: 'mechanical', meta: { subCategory: '紧固件（螺钉/螺母/垫圈）' } },
    { name: 'M4*45[50个]', discipline: 'mechanical', category: '标准件' },
    { name: 'M3牙*25长*6头径*1.0厚（30个）', discipline: 'mechanical', meta: { subCategory: '紧固件（螺钉/螺母/垫圈）' } },
    { name: 'M3*10螺丝', spec: '单价 12.9元', discipline: 'mechanical' },
    { name: 'M3*8机米', discipline: 'mechanical' },
    { name: 'M4*12塞打螺丝', discipline: 'mechanical' },
    { name: 'M3*10 沉头内六角', teamId: 'mechanical' },
  ];
  for (const item of missingCases) {
    const res = inspectScrewGrade(item);
    assert.equal(res.isScrew, true, `expected screw: ${item.name}`);
    assert.equal(res.status, 'warn_missing', `expected warn_missing for ${item.name}, got ${res.status}`);
  }

  const commaTypo = inspectScrewGrade({ name: 'M3*10 内六角螺丝', material: '12,9级', discipline: 'mechanical' });
  assert.equal(commaTypo.isScrew, true);
  assert.equal(commaTypo.status, 'warn_missing');
  assert.equal(commaTypo.hasCommaTypo, true);

  const otherCases = [
    [{ name: '304不锈钢M3*10螺丝', discipline: 'mechanical' }, '304不锈钢'],
    [{ name: 'M4*20 8.8级外六角螺栓', discipline: 'mechanical' }, '8.8级'],
    [{ name: 'M5*16 10.9级盘头螺钉', discipline: 'mechanical' }, '10.9级'],
    [{ name: 'M2*6 尼龙螺丝', discipline: 'mechanical' }, '尼龙/塑料'],
    [{ name: 'M3*8 钛合金TC4螺丝', discipline: 'mechanical' }, '钛合金'],
    [{ name: 'M3*10 A2-70 沉头螺钉', discipline: 'mechanical' }, 'A2-70'],
    [{ name: 'M3*10 12.9级 304螺丝', discipline: 'mechanical' }, '304不锈钢'],
    [{ name: 'M3*10 碳钢发黑螺丝', discipline: 'mechanical' }, '普通碳钢/铁'],
  ];
  for (const [item, expectedGrade] of otherCases) {
    const res = inspectScrewGrade(item);
    assert.equal(res.isScrew, true, `expected screw: ${item.name}`);
    assert.equal(res.status, 'warn_other_grade', `expected warn_other_grade for ${item.name}, got ${res.status}`);
    assert.equal(res.detectedGrade, expectedGrade);
  }
});

test('inspectScrewGrade ignores non-screw fasteners, tools, machining parts, and non-mechanical teams', () => {
  const ignored = [
    { name: '防松螺母', spec: '[紧固件（螺钉/螺母/垫圈）] M3', discipline: 'mechanical', meta: { subCategory: '紧固件（螺钉/螺母/垫圈）' } },
    { name: '防滑螺母m4', discipline: 'mechanical', meta: { subCategory: '紧固件（螺钉/螺母/垫圈）' } },
    { name: '双通六角铜柱M3*10螺母柱隔离柱', discipline: 'mechanical', meta: { subCategory: '紧固件（螺钉/螺母/垫圈）' } },
    { name: '304材质 M3【50个】', discipline: 'mechanical', meta: { subCategory: '紧固件（螺钉/螺母/垫圈）' } },
    { name: 'M3平垫圈 304', discipline: 'mechanical' },
    { name: 'M3热熔螺母', discipline: 'mechanical' },
    { name: '内六角扳手 M3', discipline: 'mechanical' },
    { name: '乐泰 243 螺丝胶', discipline: 'mechanical' },
    { name: '112.9mm 铝排', discipline: 'mechanical' },
    { name: '气弹簧 100N', discipline: 'mechanical' },
    { name: 'AS5048A 编码器', discipline: 'mechanical' },
    { name: 'M3*10 滚珠丝杆', discipline: 'mechanical' },
    { name: 'M3*10 轴承', discipline: 'mechanical', meta: { subCategory: '轴承 / 轴套 / 销轴' } },
    { name: '云台支架 M3*10', kind: 'machining', discipline: 'mechanical', category: 'CNC' },
    { name: 'M2尼龙螺丝', discipline: 'algorithm' },
    { name: 'M3*10螺丝', discipline: 'hardware', category: '标准件' },
    { name: '工业相机 USB3.0 锁紧线', spec: 'Micro-B 带螺钉 1.5m', discipline: 'algorithm', category: '其他' },
  ];
  for (const item of ignored) {
    const res = inspectScrewGrade(item);
    assert.equal(res.isScrew, false, `expected ignored for ${item.name}, got ${res.status}`);
    assert.equal(res.status, 'none');
  }
});

test('fixScrewGradeTo129 normalizes comma typo and appends 12.9级 cleanly', () => {
  const typo = { name: 'M3*8 12,9级螺丝', spec: '', material: '' };
  assert.equal(fixScrewGradeTo129(typo, inspectScrewGrade(typo, { discipline: 'mechanical' })), true);
  assert.equal(typo.name, 'M3*8 12.9级螺丝');
  assert.equal(inspectScrewGrade(typo, { discipline: 'mechanical' }).status, 'ok_12_9');

  const missing = { name: 'M4*20螺丝', spec: '', material: '' };
  assert.equal(fixScrewGradeTo129(missing, inspectScrewGrade(missing, { discipline: 'mechanical' })), true);
  assert.equal(missing.material, '12.9级');
  assert.equal(inspectScrewGrade(missing, { discipline: 'mechanical' }).status, 'ok_12_9');

  const sum = summarizeScrewGrades([
    { name: 'M3*8螺丝', material: '12.9', discipline: 'mechanical' },
    { name: 'M3*10螺丝', discipline: 'mechanical' },
    { name: 'M3*12 304螺丝', discipline: 'mechanical' },
    { name: 'M3防松螺母', discipline: 'mechanical' },
  ]);
  assert.deepEqual({ total: sum.total, ok: sum.okCount, missing: sum.missingCount, other: sum.otherCount }, { total: 3, ok: 1, missing: 1, other: 1 });
});

test('parseVendorBatchLines parses space, comma, tab, and bare-name rows', () => {
  const input = [
    '物品名称,数量,单位',
    'M3*12 50',
    'M3*8 内六角螺钉 200 颗',
    'M3*14, 100, 颗, 12.9级',
    'M4*20\t3\t包\t12.9级\t6.50',
    'M4*25\tDIN912\t40\t颗',
    'M4*30【100个】全牙',
    'M3*16螺丝 × 20个',
    'M3*18 12,9级 80 颗',
    '   ',
    'DIN 912',
  ].join('\n');
  const rows = parseVendorBatchLines(input);
  assert.equal(rows.length, 9);
  assert.deepEqual(rows[0], { name: 'M3*12', spec: '', quantity: '50', unit: '', price: '', material: '' });
  assert.deepEqual(rows[1], { name: 'M3*8 内六角螺钉', spec: '', quantity: '200', unit: '颗', price: '', material: '' });
  assert.deepEqual(rows[2], { name: 'M3*14', spec: '', quantity: '100', unit: '颗', price: '', material: '12.9级' });
  assert.deepEqual(rows[3], { name: 'M4*20', spec: '', quantity: '3', unit: '包', price: '6.50', material: '12.9级' });
  assert.deepEqual(rows[4], { name: 'M4*25', spec: 'DIN912', quantity: '40', unit: '颗', price: '', material: '' });
  assert.deepEqual(rows[5], { name: 'M4*30【100个】全牙', spec: '', quantity: '', unit: '', price: '', material: '' });
  assert.deepEqual(rows[6], { name: 'M3*16螺丝', spec: '', quantity: '20', unit: '个', price: '', material: '' });
  assert.deepEqual(rows[7], { name: 'M3*18 12,9级', spec: '', quantity: '80', unit: '颗', price: '', material: '' });
  assert.deepEqual(rows[8], { name: 'DIN 912', spec: '', quantity: '', unit: '', price: '', material: '' });
});

test('vendor batch form keeps implicitSubmitGuard first, renders without inline styles, and builds independent items', () => {
  assert.equal(supportsVendorBatch('mechanical', 'standard'), true);
  assert.equal(supportsVendorBatch('embedded', 'simple'), true);
  assert.equal(supportsVendorBatch('algorithm', 'simple'), true);
  assert.equal(supportsVendorBatch('publicity', 'simple'), true);
  assert.equal(supportsVendorBatch('hardware', 'pcb'), false);
  assert.equal(supportsVendorBatch('raw_material', 'simple'), false);

  const html = renderDisciplineForm({
    discipline: 'mechanical',
    mode: 'standard',
    item: null,
    vendorBatch: {
      active: true,
      shared: { vendor: '淘宝 / 天猫', subCategory: '紧固件（螺钉/螺母/垫圈）', material: '12.9级' },
      rows: [
        { name: 'M3*8全牙', spec: '', quantity: '2', unit: '包', price: '', material: '' },
        { name: '', spec: '', quantity: '', unit: '', price: '', material: '' },
      ],
    },
    esc,
    icon: () => '',
    field,
    option,
    priceInput: () => '',
    categories: procurementCategories,
  });
  const guardIdx = html.indexOf(implicitSubmitGuard);
  const stayIdx = html.indexOf('name="after" value="stay"');
  assert.ok(guardIdx > 0 && stayIdx > guardIdx);
  const buttons = [...html.matchAll(/<button\b([^>]*)>/g)].map(m => m[1]);
  const firstSubmit = buttons.find(attrs => !/\btype=["'](?:button|reset)["']/.test(attrs));
  assert.ok(firstSubmit?.includes('data-implicit-submit'));
  assert.doesNotMatch(html, /\bstyle=/i, 'must not emit inline styles under strict CSP');
  assert.match(html, /批量加入本次采购单（1 件）/);

  const items = buildVendorBatchItems({
    form: {
      dataset: { discipline: 'mechanical', mode: 'standard' },
      _values: {
        subCategory: '紧固件（螺钉/螺母/垫圈）',
        vendor: '淘宝紧固件旗舰店',
        material: '12.9级',
        category: '标准件',
        unit: '颗',
        price: '0.10',
        url: 'https://item.taobao.com/item.htm?id=123',
        itemNote: '底盘共用',
      },
    },
    inputs: f => f._values,
    rows: [
      { name: 'M3*8', spec: '', quantity: '100', unit: '', price: '', material: '' },
      { name: 'M3*12', spec: 'DIN912 M3×12', quantity: '', unit: '包', price: '5.5', material: '304' },
      { name: '', spec: '', quantity: '', unit: '', price: '', material: '' },
    ],
    safeUrl,
    cents,
    itemImages: [{ id: 'img-1', name: 'ref.png', size: 100, mimeType: 'image/png' }],
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].vendor, '淘宝紧固件旗舰店');
  assert.equal(items[0].spec, '[紧固件（螺钉/螺母/垫圈）] M3*8');
  assert.equal(items[0].material, '12.9级');
  assert.equal(items[0].quantity, 100);
  assert.equal(items[0].unit, '颗');
  assert.equal(items[0].unitPriceCents, 10);
  assert.equal(items[0].url, 'https://item.taobao.com/item.htm?id=123');
  assert.equal(items[0].note, '底盘共用');
  assert.deepEqual(items[0].imageFileIds, ['img-1']);

  assert.equal(items[1].spec, '[紧固件（螺钉/螺母/垫圈）] DIN912 M3×12');
  assert.equal(items[1].quantity, 1);
  assert.equal(items[1].unit, '包');
  assert.equal(items[1].unitPriceCents, 550);
  assert.equal(items[1].material, '304');
  assert.deepEqual(items[1].imageFileIds, ['img-1']);

  assert.throws(
    () => buildVendorBatchItems({
      form: { dataset: { discipline: 'mechanical', mode: 'standard' }, _values: { unit: '颗' } },
      inputs: f => f._values,
      rows: [{ name: '', spec: 'M3*8', quantity: '10', unit: '', price: '', material: '' }],
      safeUrl,
      cents,
    }),
    /第 1 行缺少物品名称/
  );
  assert.throws(
    () => buildVendorBatchItems({
      form: { dataset: { discipline: 'mechanical', mode: 'standard' }, _values: { unit: '颗' } },
      inputs: f => f._values,
      rows: [{ name: '', spec: '', quantity: '', unit: '', price: '', material: '' }],
      safeUrl,
      cents,
    }),
    /请至少填写一件物品的名称/
  );
});
