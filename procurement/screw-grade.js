// 机械采购螺丝 12.9 级自动检测 & 同商家多件批量快速粘贴解析（纯函数 ESM，前后端/单测共用）。

const NON_SCREW_CATEGORIES = new Set([
  'CNC', '碳纤维', '玻璃纤维', '铝方管', '3D打印', '板材', '原料',
  'PCB打样', '电子元器件', '开发板与模块', '线材', '宣传物料',
]);

const FASTENER_SUB_RE = /紧固件|螺钉|螺丝|螺栓/;
const NON_FASTENER_SUB_RE = /轴承|轴套|销轴|铝型材|碳管|板材|气动|同步带|同步轮|传动件|工具/;

const TOOL_OR_ACCESSORY_RE = /螺丝刀|螺丝批|批头|起子|扳手|套筒|丝锥|板牙|攻丝|钻头|螺丝胶|螺纹胶|厌氧胶|乐泰|收纳盒|零件盒|拉铆枪|铆钉枪|螺丝帽|螺帽/;
const STRONG_SCREW_RE = /螺丝|螺钉|螺栓|机米|紧定|顶丝|自攻钉|自攻丝|自攻|钻尾钉|膨胀钉|拉爆|塞打|手拧|波珠螺丝|螺杆|牙条/;
const SECONDARY_SCREW_RE = /内六角|外六角|杯头|圆头|半圆头|盘头|沉头|平头|平杯|圆杯|平端|尖端|凹端|凸端|球端|圆柱头|大扁头|伞头|无头|头径|全牙|半牙|全螺纹|半螺纹|DIN\s*(?:912|7991|7985|7380|916|913|914|915|933|931|965|963)|ISO\s*(?:7380|4762|10642|4029|4026|4017)|GB\/?T?\s*(?:70\.1|70\.2|70\.3|70\.4|77|78|79|80|818|819|5782|5783|67|68)/i;
const HEAD_ONLY_SCREW_RE = /杯头|沉头|圆头|半圆头|盘头|平杯|圆杯|平端|尖端|凹端|圆柱头|大扁头|伞头|DIN\s*(?:912|7991|7985|7380|916|913|914|915|933|931)|ISO\s*(?:7380|4762|10642|4029)|GB\/?T?\s*(?:70\.1|70\.2|70\.3|70\.4|77|78|79|80|5782|5783)/i;
const THREAD_LEN_RE = /(?<![A-Za-z0-9])M\s*(?:1(?:\.[246])?|2(?:\.5)?|3|4|5|6|8|10|12|14|16|20)\s*牙?\s*[*×xX\-]\s*\d+(?:\.\d+)?(?![A-Za-z0-9])/i;
const THREAD_DIA_RE = /(?<![A-Za-z0-9])M\s*(?:1(?:\.[246])?|2(?:\.5)?|3|4|5|6|8|10|12|14|16|20)(?![A-Za-z0-9])/i;

const NON_SCREW_PART_RE = /螺母|垫圈|垫片|弹垫|平垫|挡圈|卡簧|铜柱|铝柱|隔离柱|螺柱|衬套|轴套|销轴|定位销|圆柱销|弹性销|开口销|铆钉|平键|半圆键|合页|铰链|嵌件|牙套|钢丝螺套|护套|扎带|线夹|滑块|T型块|轴承|齿轮|同步轮|联轴器|铝排|编码器|弹簧|气弹簧|滚珠|磁铁|吸盘|脚杯|地脚|导轨|丝杆|丝杠|光轴|型材|角码|角件|支架|耳座|接头|气管|电池|电调|电机|导线|硅胶线|锁紧线|线缆|开关|按钮|电阻|电容|芯片/;
const ACCESSORY_PHRASE_RE = /(?:配|带|含|送|附带?)(?:304|316L?|201|8\.8|10\.9|12\.9级?|防松|法兰|六角|尼龙|不锈钢|镀锌|发黑|铜|铝)*(?:螺母|垫圈|垫片|弹垫|平垫|扳手|螺帽)/gi;

const GRADE_129_RE = /(?<![\d¥￥*×xX.])12\.9(?!\d|\s*(?:mm|cm|kg|ml|hz|元|块))/i;
const GRADE_129_COMMA_RE = /(?<!\d)12[,，]9(?!\d)/;
export const GRADE_129_COMMA_GLOBAL_RE = /(?<!\d)12[,，]9(?!\d)/g;

const STRICT_OTHER_GRADES = [
  [/\b(?:A2-70|A2-80|A4-70|A4-80|SUS304|SUS316|SUS410)\b/i, m => m.toUpperCase()],
  [/(?<![A-Za-z0-9.])(4\.6|4\.8|5\.6|5\.8|6\.8|8\.8|9\.8|10\.9)(?!\d)/, m => `${m}级`],
  [/(?<![A-Za-z0-9])(201|304|316L?|410|430)(?![A-Za-z0-9])/i, m => `${m.toUpperCase()}不锈钢`],
  [/不锈钢/, () => '不锈钢'],
  [/尼龙|PA66|PA6|POM|塑料|亚克力|PTFE|铁氟龙|特氟龙|绝缘/i, () => '尼龙/塑料'],
  [/钛合金|TC4|GR5|纯钛/i, () => '钛合金'],
  [/黄铜|紫铜|纯铜|白铜|红铜/, () => '铜质'],
  [/铝合金|6061|7075|2024|5052|6063|纯铝/, () => '铝合金'],
];

const SOFT_OTHER_GRADES = [
  [/(?<!合金)碳钢|镀锌铁|铁镀锌|Q235|45#|45号钢/i, () => '普通碳钢/铁'],
];

const NONE_RESULT = Object.freeze({
  isScrew: false,
  status: 'none',
  detectedGrade: '',
  hasCommaTypo: false,
  label: '',
  shortLabel: '',
  message: '',
});

function nfkc(value) {
  return String(value ?? '').normalize('NFKC').trim();
}

export function stripLeadingSpecTags(spec) {
  let out = nfkc(spec);
  while (out.startsWith('[')) {
    const end = out.indexOf(']');
    if (end <= 0 || end > 60) break;
    out = out.slice(end + 1).trim();
  }
  return out;
}

export function isMechanicalScrewContext(item = {}, opts = {}) {
  if (!item || typeof item !== 'object') return false;
  if (item.kind === 'machining') return false;
  const category = nfkc(item.category || opts.category);
  if (category && NON_SCREW_CATEGORIES.has(category)) return false;

  const itemDisc = nfkc(item.discipline);
  const optDisc = nfkc(opts.discipline);
  if (itemDisc && itemDisc !== 'mechanical') return false;
  if (!itemDisc && optDisc && optDisc !== 'mechanical') return false;
  if (itemDisc === 'mechanical' || optDisc === 'mechanical') return true;

  const teamId = nfkc(opts.teamId || item.teamId);
  const teamName = nfkc(opts.teamName || item.teamName);
  return teamId === 'mechanical' || teamName === '机械组';
}

export function inspectScrewGrade(item = {}, opts = {}) {
  if (!isMechanicalScrewContext(item, opts)) return NONE_RESULT;

  const name = nfkc(item.name);
  const cleanSpec = stripLeadingSpecTags(item.spec);
  const material = nfkc(item.material);
  const note = nfkc(item.note);
  const category = nfkc(item.category || opts.category);
  const subCategory = nfkc(item.meta?.subCategory || item.subCategory || opts.subCategory);

  if (!name && !cleanSpec) return NONE_RESULT;

  const isFastenerSub = FASTENER_SUB_RE.test(subCategory);
  const isNonFastenerSub = !isFastenerSub && NON_FASTENER_SUB_RE.test(subCategory);
  const nameClean = name.replace(ACCESSORY_PHRASE_RE, ' ');
  const coreText = `${name} ${cleanSpec}`.trim();
  const coreClean = coreText.replace(ACCESSORY_PHRASE_RE, ' ');

  if (TOOL_OR_ACCESSORY_RE.test(coreClean)) return NONE_RESULT;

  const hasStrongInName = STRONG_SCREW_RE.test(nameClean);
  const hasStrongInCore = hasStrongInName || STRONG_SCREW_RE.test(coreClean);

  if (isNonFastenerSub && !hasStrongInName) return NONE_RESULT;

  const hasNonScrewInName = NON_SCREW_PART_RE.test(nameClean);
  const hasNonScrewInCore = hasNonScrewInName || NON_SCREW_PART_RE.test(coreClean);
  const hasThreadLen = THREAD_LEN_RE.test(coreClean);
  const hasThreadDia = THREAD_DIA_RE.test(coreClean);
  const hasSecondary = SECONDARY_SCREW_RE.test(coreClean);
  const hasHeadOnly = HEAD_ONLY_SCREW_RE.test(coreClean);

  let isScrew = false;
  if (hasStrongInName) {
    // 排除“双通六角铜柱M3*10螺柱”或“滚珠丝杆”等主词为非螺丝件的条目
    isScrew = !(/滚珠丝[杆杠]|梯形丝[杆杠]|铜柱|铝柱|隔离柱|螺母柱/.test(nameClean) && !/螺丝|螺钉|螺栓/.test(nameClean));
  } else if (hasStrongInCore && !hasNonScrewInName) {
    isScrew = true;
  } else if (!hasNonScrewInCore) {
    const isBareStandard = !subCategory && (!category || category === '标准件');
    if (hasThreadLen && (isFastenerSub || hasSecondary || isBareStandard)) isScrew = true;
    else if (hasHeadOnly && (hasThreadDia || isFastenerSub || /DIN|ISO|GB/i.test(coreClean))) isScrew = true;
    else if (isFastenerSub && hasSecondary && hasThreadDia) isScrew = true;
  }

  if (!isScrew) return NONE_RESULT;

  const rawGradeText = [item.name, stripLeadingSpecTags(item.spec), item.material, item.note]
    .map(v => String(v ?? '').trim())
    .join(' ');
  const gradeText = [name, cleanSpec, material, note].join(' ').replace(ACCESSORY_PHRASE_RE, ' ');
  const has129 = GRADE_129_RE.test(gradeText);
  const hasCommaTypo = !has129 && GRADE_129_COMMA_RE.test(rawGradeText);

  const strictOthers = [];
  for (const [re, fmt] of STRICT_OTHER_GRADES) {
    const match = re.exec(gradeText);
    if (!match) continue;
    const label = fmt(match[1] || match[0]);
    if (label === '不锈钢' && strictOthers.some(v => v.includes('不锈钢'))) continue;
    if (!strictOthers.includes(label)) strictOthers.push(label);
  }
  const softOthers = [];
  if (!has129 && !strictOthers.length) {
    for (const [re, fmt] of SOFT_OTHER_GRADES) {
      const match = re.exec(gradeText);
      if (match) {
        softOthers.push(fmt(match[1] || match[0]));
        break;
      }
    }
  }

  if (has129 && strictOthers.length) {
    const other = strictOthers[0];
    return {
      isScrew: true,
      status: 'warn_other_grade',
      detectedGrade: other,
      hasCommaTypo: false,
      label: `12.9 与 ${other} 冲突`,
      shortLabel: `12.9/${other}冲突`,
      message: `同时检测到 12.9 与「${other}」，请核对实际强度等级与材质是否一致。`,
    };
  }
  if (has129) {
    return {
      isScrew: true,
      status: 'ok_12_9',
      detectedGrade: '12.9级',
      hasCommaTypo: false,
      label: '已确认 12.9级',
      shortLabel: '12.9级',
      message: '已检测到 12.9 级强度标识。',
    };
  }
  const other = strictOthers[0] || softOthers[0] || '';
  if (other) {
    return {
      isScrew: true,
      status: 'warn_other_grade',
      detectedGrade: other,
      hasCommaTypo,
      label: `非 12.9级（${other}）`,
      shortLabel: `非12.9·${other}`,
      message: `检测到为「${other}」，不是 12.9 级螺丝，请核实是否误选（确需该材质可继续提交）。`,
    };
  }
  if (hasCommaTypo) {
    return {
      isScrew: true,
      status: 'warn_missing',
      detectedGrade: '',
      hasCommaTypo: true,
      label: '格式待规范（12,9）',
      shortLabel: '12,9→12.9',
      message: '检测到「12,9」逗号写法，建议规范为「12.9级」以便核对与下单。',
    };
  }
  return {
    isScrew: true,
    status: 'warn_missing',
    detectedGrade: '',
    hasCommaTypo: false,
    label: '未标注 12.9级',
    shortLabel: '未标12.9级',
    message: '未检测到 12.9 级强度等级，请确认是否为 12.9 级螺丝并在名称或材质中标明。',
  };
}

export function summarizeScrewGrades(items = [], opts = {}) {
  const flagged = [];
  let total = 0;
  let okCount = 0;
  let missingCount = 0;
  let otherCount = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const check = inspectScrewGrade(item, opts);
    if (!check.isScrew) continue;
    total++;
    if (check.status === 'ok_12_9') okCount++;
    else if (check.status === 'warn_missing') {
      missingCount++;
      flagged.push({ index: i, item, check });
    } else if (check.status === 'warn_other_grade') {
      otherCount++;
      flagged.push({ index: i, item, check });
    }
  }
  return { total, okCount, missingCount, otherCount, flagged };
}

export function fixScrewGradeTo129(target, check = null) {
  const fields = ['name', 'spec', 'material', 'note'];
  let replaced = false;
  if (check?.hasCommaTypo) {
    for (const k of fields) {
      if (typeof target[k] === 'string' && GRADE_129_COMMA_RE.test(target[k])) {
        target[k] = target[k].replace(GRADE_129_COMMA_GLOBAL_RE, '12.9');
        replaced = true;
      }
    }
    if (replaced) return true;
  }
  const cur = String(target.material ?? '').trim();
  if (check?.status === 'warn_other_grade') {
    target.material = '12.9级';
    return true;
  }
  if (!GRADE_129_RE.test(cur.normalize('NFKC'))) {
    target.material = cur ? `${cur} 12.9级` : '12.9级';
    return true;
  }
  return false;
}

export function formatScrewConfirmText(flagged, actionLabel = '继续操作') {
  const lines = flagged.slice(0, 6).map(({ item, check }) => {
    const name = String(item?.name || '未命名螺丝').trim();
    return `· ${name}（${check.label}）`;
  });
  if (flagged.length > 6) lines.push(`· …另有 ${flagged.length - 6} 件`);
  return `检测到 ${flagged.length} 件机械螺丝未确认为 12.9 级：\n${lines.join('\n')}\n\n是否仍按当前内容${actionLabel}？\n（点「取消」可返回修改或一键标为 12.9级）`;
}

const KNOWN_UNITS = '颗|个|件|盒|包|袋|套|根|米|条|卷|片|块|张|把|批|箱|对|副|支|组|瓶|桶|粒|只|枚';
const QTY_CELL_RE = new RegExp(`^(\\d{1,7})\\s*(${KNOWN_UNITS})?$`);
const UNIT_ONLY_RE = new RegExp(`^(?:${KNOWN_UNITS}|[A-Za-z]{1,4})$`);
const PRICE_RE = /^(?:[¥￥]\s*)?(\d+(?:\.\d{1,2})?)$/;
const GRADE_LIKE_RE = /12[.,，]9|10\.9|8\.8|4\.8|304|316|201|不锈钢|合金钢|碳钢|尼龙|钛合金|黄铜|铝合金|6061|7075|发黑|镀锌/;
const TRAILING_QTY_RE = new RegExp(`^(.+?)\\s+(?:[*×xX]\\s*)?(\\d{1,7})\\s*(${KNOWN_UNITS})?$`);
const NO_SPLIT_TAIL_RE = /(?:DIN|ISO|GB\/?T?|M|Φ|R|L|H|W|D|铝合金|不锈钢|铝型材|型材|欧标|国标|乐泰|轴承|型号|规格|[-_*×])$/i;
const HEADER_LINE_RE = /^(?:序号[\t,，])?(?:物品|物料|商品|零件)?名称[\t,，|]/;

function clampQty(raw, fallback = 1) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(1000000, n);
}

function assignTrailingMeta(cols, row) {
  for (const raw of cols) {
    const val = raw.trim();
    if (!val) continue;
    if (!row.unit && UNIT_ONLY_RE.test(val)) {
      row.unit = val;
      continue;
    }
    if (!row.material && GRADE_LIKE_RE.test(val)) {
      row.material = val;
      continue;
    }
    const priceMatch = PRICE_RE.exec(val);
    if (!row.price && priceMatch) {
      row.price = priceMatch[1];
      continue;
    }
    if (!row.material) row.material = val;
    else if (!row.spec) row.spec = val;
  }
}

export function parseVendorBatchLines(text, { defaultQuantity = '' } = {}) {
  const rows = [];
  const rawLines = String(text ?? '').split(/\r?\n/);
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line || HEADER_LINE_RE.test(line)) continue;

    const row = {
      name: '',
      spec: '',
      quantity: defaultQuantity === '' ? '' : String(clampQty(defaultQuantity, 1)),
      unit: '',
      price: '',
      material: '',
    };

    const protectedLine = line.replace(GRADE_129_COMMA_GLOBAL_RE, '12\u00009');
    if (protectedLine.includes('\t') || /[,，|]/.test(protectedLine)) {
      const sep = protectedLine.includes('\t') ? /\t/ : /\s*[,，|]\s*/;
      const cols = protectedLine.split(sep).map(s => s.replaceAll('12\u00009', '12,9').trim());
      if (!cols[0]) continue;
      row.name = cols[0];
      let qtyIdx = -1;
      let qtyMatch = null;
      for (let i = 1; i < cols.length; i++) {
        const m = QTY_CELL_RE.exec(cols[i]);
        if (m) {
          qtyIdx = i;
          qtyMatch = m;
          break;
        }
      }
      if (qtyIdx >= 1 && qtyMatch) {
        if (qtyIdx > 1) row.spec = cols.slice(1, qtyIdx).filter(Boolean).join(' ');
        row.quantity = String(clampQty(qtyMatch[1], 1));
        if (qtyMatch[2]) row.unit = qtyMatch[2];
        assignTrailingMeta(cols.slice(qtyIdx + 1), row);
      } else {
        row.spec = cols.slice(1).filter(Boolean).join(' ');
      }
      rows.push(row);
      continue;
    }

    const normalized = line.replace(/\s+/g, ' ');
    const tail = TRAILING_QTY_RE.exec(normalized);
    if (tail) {
      const left = tail[1].trim();
      const qtyNum = Number(tail[2]);
      const unitStr = tail[3] || '';
      const hasExplicitUnitOrMul = Boolean(unitStr) || /\s[*×xX]\s*\d/.test(normalized);
      const validSplit = Boolean(left) && qtyNum >= 1 && (hasExplicitUnitOrMul || !NO_SPLIT_TAIL_RE.test(left));
      if (validSplit) {
        row.name = left;
        row.quantity = String(clampQty(qtyNum, 1));
        if (unitStr) row.unit = unitStr;
        rows.push(row);
        continue;
      }
    }

    row.name = normalized;
    rows.push(row);
  }
  return rows;
}
