// 采购类别独立于是否附图和具体加工工艺；旧 BOM 的工艺名与电子/电控常见名称均可归入统一类别。
export const categories = [
  'CNC', '碳纤维', '玻璃纤维', '铝方管', '3D打印', '板材', '原料', '标准件',
  'PCB打样', '电子元器件', '开发板与模块', '线材', '宣传物料', '其他'
];
export const disciplineIds = ['mechanical', 'hardware', 'embedded', 'algorithm', 'publicity', 'raw_material'];
const aliases = new Map([
  ['cnc', 'CNC'], ['cnc机加工', 'CNC'], ['cnc加工', 'CNC'],
  ['碳板', '碳纤维'], ['碳板切割', '碳纤维'], ['碳纤', '碳纤维'], ['碳纤维板', '碳纤维'],
  ['玻纤', '玻璃纤维'], ['玻纤板', '玻璃纤维'], ['玻纤板加工', '玻璃纤维'], ['玻璃纤维板', '玻璃纤维'],
  ['方管', '铝方管'], ['铝方管加工', '铝方管'], ['铝合金方管', '铝方管'], ['方管加工', '铝方管'],
  ['3d打印', '3D打印'], ['打印件', '3D打印'], ['金属3d打印', '3D打印'], ['光敏树脂', '3D打印'], ['尼龙打印', '3D打印'],
  ['fr4', '玻璃纤维'], ['fr-4', '玻璃纤维'], ['cf', '碳纤维'], ['机加工', 'CNC'], ['铣件', 'CNC'],
  ['线缆', '线材'], ['电线', '线材'], ['电缆', '线材'], ['硅胶线', '线材'], ['接插件', '线材'], ['端子线', '线材'],
  ['钣金', '板材'], ['钣金加工', '板材'], ['钣金折弯', '板材'], ['激光切割', '板材'],
  ['原料', '原料'], ['原材料', '原料'], ['毛坯', '原料'], ['毛坯料', '原料'], ['棒材', '原料'], ['铝板', '原料'], ['铝棒', '原料'], ['钢板', '原料'], ['钢棒', '原料'],
  ['pcb', 'PCB打样'], ['pcb打样', 'PCB打样'], ['pcb制板', 'PCB打样'], ['smt', 'PCB打样'], ['贴片打样', 'PCB打样'], ['电路板', 'PCB打样'],
  ['元器件', '电子元器件'], ['电子元件', '电子元器件'], ['元件', '电子元器件'], ['芯片', '电子元器件'], ['阻容', '电子元器件'], ['电阻', '电子元器件'], ['电容', '电子元器件'], ['电感', '电子元器件'], ['连接器', '电子元器件'],
  ['开发板', '开发板与模块'], ['核心板', '开发板与模块'], ['模块', '开发板与模块'], ['传感器', '开发板与模块'], ['电机', '开发板与模块'], ['电调', '开发板与模块'], ['工业相机', '开发板与模块'], ['镜头', '开发板与模块'], ['算力板', '开发板与模块'],
  ['宣传', '宣传物料'], ['海报', '宣传物料'], ['横幅', '宣传物料'], ['展架', '宣传物料'], ['易拉宝', '宣传物料'], ['队服', '宣传物料'], ['文化衫', '宣传物料'], ['周边', '宣传物料'], ['文创', '宣传物料'], ['贴纸', '宣传物料'], ['宣传品', '宣传物料']
]);
const legacyProcesses = ['铝方管', '打印件', '金属3d打印', '钢件铨洲'];

export function knownCategory(value) {
  const name = String(value || '').normalize('NFKC').trim();
  return categories.includes(name) ? name : aliases.get(name.toLowerCase().replace(/\s+/g, ''));
}

export function inferDiscipline(item = {}) {
  if (disciplineIds.includes(item.discipline)) return item.discipline;
  const cat = itemCategory(item);
  if (cat === '原料' || item.meta?.subType === 'raw_material') return 'raw_material';
  if (['PCB打样', '电子元器件'].includes(cat)) return 'hardware';
  if (['开发板与模块', '线材'].includes(cat)) return 'embedded';
  if (cat === '宣传物料') return 'publicity';
  if (['CNC', '碳纤维', '玻璃纤维', '铝方管', '3D打印', '板材', '标准件'].includes(cat) || item.kind === 'machining') return 'mechanical';
  return '';
}

export function itemCategory(item) {
  if (item.category==='其他' && knownCategory(item.process)==='铝方管') return '铝方管';
  return knownCategory(item.category) || (item.kind === 'standard' ? '标准件' : knownCategory(item.process) || '其他');
}

// 只有 CNC 加工件可以攻丝；碳纤维板等其他类别不可攻丝、无需攻丝标注。
export function supportsTapping(itemOrCategory) {
  const cat = typeof itemOrCategory === 'string'
    ? (knownCategory(itemOrCategory) || itemOrCategory)
    : itemCategory(itemOrCategory || {});
  return cat === 'CNC';
}

export function folderProcess(path) {
  return path.replaceAll('\\','/').split('/').slice(0, -1).reverse().map(name=>name.replace(/^\d+[-_.、]+/,'')).find(name => knownCategory(name) || legacyProcesses.includes(name)) || '';
}
