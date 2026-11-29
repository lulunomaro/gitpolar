// Keep STEP categories identical across the model form, folder imports, ZIPs and saved requests.
export const machiningCategories = ['碳板', 'cnc', '铝方管', '玻纤板', '打印件', '金属3d打印', '钢件铨洲', '钣金加工', '其他'];
const aliases = {
  '碳板': ['碳板切割', '碳板加工', '碳纤维板', '碳纤维', '碳纤', 'CF'],
  cnc: ['CNC机加工', 'CNC加工', '铣件', '机加', '机加工'],
  '铝方管': ['方管', '铝方管加工', '方管加工', '铝合金方管'],
  '玻纤板': ['玻纤', 'FR4', 'FR-4', '玻纤板加工', '玻璃纤维板'],
  '打印件': ['3D打印', '3D打印件'], '金属3d打印': ['金属打印', '金属3D打印件'],
  '钢件铨洲': ['钢件', '钢件加工'], '钣金加工': ['钣金'], '标准件': [], '其他': []
};
const key = value => String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '');
const names = new Map(Object.entries(aliases).flatMap(([name, variants]) => [name, ...variants].map(alias => [key(alias), name])));
export const category = value => names.get(key(value)) || String(value ?? '').trim();
export function folderCategory(path) {
  for (const folder of path.replaceAll('\\', '/').split('/').slice(0, -1).reverse()) {
    const match = names.get(key(folder).replace(/^\d+[-_.、]+/, ''));
    if (match) return match;
  }
  return '';
}
