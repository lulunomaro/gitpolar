/**
 * @file       procurement-inventory-match.mjs
 * @brief      采购物料与本地现有库存（及在途待入库采购项）的智能配对引擎。
 */

const LCSC_RE = /\bc\d{4,10}\b/gi;
const THREAD_RE = /\bm\d+(?:\.\d+)?(?:x\d+(?:\.\d+)?)?\b/gi;
const STOP_CONNECTORS_RE = /(?:的|与|和|及|或|用于|适配|材质|材料|共|每条|长度|宽度|高度|厚度)/g;
const NOISE_TOKENS = new Set([
  'mm', 'cm', 'kg', 'awg', 'oz', 'pcs', 'set', 'sets',
  'din', 'gb', 'iso', 't6', 't5', 'v1', 'v2', 'v3',
]);

function toHalfWidth(str) {
  return String(str || '').replace(/[\uff01-\uff5e]/g, ch =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  );
}

/**
 * @brief  清理规格文本中的表单模板前缀与空占位符，统一尺寸乘号与螺纹写法。
 */
export function normalizeProcurementText(raw) {
  let s = toHalfWidth(String(raw || '')).toLowerCase();
  s = s
    .replace(/\[[^\]]{1,30}\]/g, ' ')
    .replace(/封装\s*[:：]\s*\/(?:\s*[·•])?/g, ' ')
    .replace(/立创(?:商城)?编号\s*[:：]\s*\/?/g, ' ')
    .replace(/(?:形状|尺寸|板厚|铜厚|封装|立创(?:商城)?编号|品牌|位号|表面处理|公差要求)\s*[:：]/g, ' ')
    .replace(/螺钉/g, '螺丝')
    .replace(/(\bm\d+(?:\.\d+)?)\s*[×xX\*-]\s*(\d+(?:\.\d+)?)/gi, '$1x$2')
    .replace(/(\d+(?:\.\d+)?)\s*mm\b/gi, '$1')
    .replace(/(\d+(?:\.\d+)?)\s*[×xX\*]\s*(\d+(?:\.\d+)?)(?:\s*[×xX\*]\s*(\d+(?:\.\d+)?))?/g, (_, a, b, c) =>
      c ? `${a}x${b}x${c}` : `${a}x${b}`
    )
    .replace(/[·•,，。；;、/\\|()（）【】"'`~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

function compactText(norm) {
  return norm.replace(/\s+/g, '');
}

function extractFeatures(item = {}) {
  const rawCombined = [
    item.name || '',
    item.spec || '',
    item.material || '',
    item.lcscCode || item.meta?.lcscCode || '',
    item.package || item.meta?.package || '',
  ].join(' ');
  const lcscCodes = new Set((toHalfWidth(rawCombined).match(LCSC_RE) || []).map(v => v.toLowerCase()));
  const normName = normalizeProcurementText(item.name || '');
  const normSpec = normalizeProcurementText(
    [item.spec || '', item.material || '', item.package || item.meta?.package || ''].join(' ')
  );
  const normAll = `${normName} ${normSpec}`.trim();

  const threads = new Set((normAll.match(THREAD_RE) || []).map(v => v.toLowerCase()));
  const modelTokens = new Set();
  for (const tok of normAll.match(/[a-z0-9]+(?:[.-][a-z0-9]+)*/g) || []) {
    if (tok.length < 2) continue;
    if (NOISE_TOKENS.has(tok)) continue;
    if (/^\d+$/.test(tok) && tok.length < 3) continue; // 忽略孤立小数字如 "4"、"10"
    modelTokens.add(tok);
  }

  const cjkRuns = [];
  const cleanedForCjk = normName.replace(STOP_CONNECTORS_RE, ' ');
  for (const run of cleanedForCjk.match(/[\u4e00-\u9fff]+/g) || []) {
    if (run.length >= 2) cjkRuns.push(run);
  }
  const cjkBigrams = new Set();
  for (const run of cjkRuns) {
    if (run.length === 2) {
      cjkBigrams.add(run);
    } else {
      for (let i = 0; i <= run.length - 2; i++) {
        cjkBigrams.add(run.slice(i, i + 2));
      }
    }
  }

  return {
    normName,
    compactName: compactText(normName),
    normSpec,
    normAll,
    compactAll: compactText(normAll),
    lcscCodes,
    threads,
    modelTokens,
    cjkRuns,
    cjkBigrams,
  };
}

function setsIntersect(a, b) {
  for (const v of a) {
    if (b.has(v)) return true;
  }
  return false;
}

function countIntersection(a, b) {
  let n = 0;
  for (const v of a) {
    if (b.has(v)) n++;
  }
  return n;
}

function hasThreadConflict(qThreads, sThreads) {
  if (!qThreads.size || !sThreads.size) return false;
  if (setsIntersect(qThreads, sThreads)) return false;
  // 若查询指定了 m3x12 而库存是 m3（或反之），检查直径前缀是否至少一致
  const diam = t => t.split('x')[0];
  const qDiams = new Set([...qThreads].map(diam));
  const sDiams = new Set([...sThreads].map(diam));
  if (!setsIntersect(qDiams, sDiams)) return true; // M4 vs M3 直接冲突
  // 同直径但双方都写了明确长度且长度不一致（如 m3x12 vs m3x65）
  const qHasLen = [...qThreads].some(t => t.includes('x'));
  const sHasLen = [...sThreads].some(t => t.includes('x'));
  return qHasLen && sHasLen;
}

/**
 * @brief  计算待购项与单条库存记录的匹配得分。
 * @return { score, level, reason } 或 null（不构成有效匹配）
 */
export function scoreInventoryCandidate(queryFeat, stockFeat) {
  if (!queryFeat.compactName && !queryFeat.lcscCodes.size && !queryFeat.modelTokens.size) {
    return null;
  }

  // 1. 立创商城编号精准匹配（Cxxxxxx）
  if (queryFeat.lcscCodes.size && stockFeat.lcscCodes.size && setsIntersect(queryFeat.lcscCodes, stockFeat.lcscCodes)) {
    return { score: 100, level: 'exact', reason: '立创编号一致' };
  }

  const threadConflict = hasThreadConflict(queryFeat.threads, stockFeat.threads);
  const threadExact = queryFeat.threads.size > 0 && setsIntersect(queryFeat.threads, stockFeat.threads);
  const sharedModels = countIntersection(queryFeat.modelTokens, stockFeat.modelTokens);
  const sharedBigrams = countIntersection(queryFeat.cjkBigrams, stockFeat.cjkBigrams);
  const qName = queryFeat.compactName;
  const sName = stockFeat.compactName;

  // 2. 名称完全一致
  if (qName.length >= 2 && qName === sName) {
    if (threadConflict) {
      return { score: 56, level: 'similar', reason: '同名不同规格' };
    }
    if (!queryFeat.normSpec || !stockFeat.normSpec || queryFeat.normSpec === stockFeat.normSpec || threadExact || sharedModels > 0) {
      return { score: 95, level: 'exact', reason: '名称与规格一致' };
    }
    return { score: 84, level: 'exact', reason: '物料名称一致' };
  }

  // 若查询明确指定了不兼容的螺纹规格（如查 M4*10 而库存是 M3*65），排除误报
  if (threadConflict) return null;

  // 3. 名称包含关系（例如 "红外测距" ↔ "红外测距模块"、"滑块" ↔ "滑轨滑块"）
  const nameContained =
    qName.length >= 2 &&
    sName.length >= 2 &&
    (sName.includes(qName) || qName.includes(sName));

  if (nameContained) {
    if (threadExact || sharedModels > 0) {
      return { score: 91, level: 'exact', reason: '名称与型号规格匹配' };
    }
    if (!queryFeat.threads.size && (qName.length >= 2)) {
      return { score: qName.length >= 3 ? 80 : 72, level: qName.length >= 3 ? 'exact' : 'similar', reason: '已有同类库存' };
    }
  }

  // 4. 核心中文词重叠 + 螺纹或型号一致（例如 "沉头螺丝 M3×12" ↔ "12.9级高强度沉头内六角螺丝 [紧固件] M3*12，沉头"）
  if (sharedBigrams >= 1 && (threadExact || sharedModels >= 1)) {
    return {
      score: sharedBigrams >= 2 ? 90 : 83,
      level: 'exact',
      reason: threadExact ? '规格与品类一致' : '型号与品类一致',
    };
  }

  // 5. 高辨识度型号代码直接命中（如输入名称 "MGN9H" 或 "STM32G474RET6" 或 "6704ZZ"）
  if (sharedModels >= 1) {
    const strongModel = [...queryFeat.modelTokens].some(
      tok => stockFeat.modelTokens.has(tok) && /[a-z]/.test(tok) && /\d/.test(tok) && tok.length >= 4 && !/^m\d+/.test(tok)
    );
    if (strongModel) {
      return { score: 86, level: 'exact', reason: '型号代码一致' };
    }
  }

  // 6. 中文核心词高度重合且无规格冲突（例如未填规格时输入 "沉头内六角螺丝" 或 "拓竹热端"）
  if (!queryFeat.threads.size && queryFeat.cjkBigrams.size >= 2 && sharedBigrams >= 2) {
    const ratio = sharedBigrams / queryFeat.cjkBigrams.size;
    if (ratio >= 0.66) {
      return { score: 70, level: 'similar', reason: '相近库存物料' };
    }
  }

  return null;
}

function cleanDisplaySpec(spec) {
  return String(spec || '')
    .replace(/\s*封装\s*[:：]\s*\/(?:\s*[·•]\s*立创(?:商城)?编号\s*[:：]\s*\/)?/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @brief  批量执行采购明细与现有库存/在途待入库明细的配对。
 * @param  {Array} queryItems   前端待检查条目数组
 * @param  {Array} stockRows    pc_inventory 中 quantity > 0 的记录
 * @param  {Array} transitRows  已审批/已下单待入库的在途记录
 */
export function matchInventoryBatch(queryItems, stockRows = [], transitRows = []) {
  const preparedStock = stockRows
    .filter(row => Number(row.quantity) > 0)
    .map(row => ({
      row,
      feat: extractFeatures(row),
    }));

  const preparedTransit = transitRows
    .filter(row => Number(row.quantity) > 0)
    .map(row => ({
      row,
      feat: extractFeatures(row),
    }));

  const results = [];
  for (let idx = 0; idx < queryItems.length; idx++) {
    const q = queryItems[idx] || {};
    const key = typeof q.key === 'string' && q.key ? q.key : String(idx);
    const qFeat = extractFeatures(q);

    const stockHits = [];
    for (const cand of preparedStock) {
      const hit = scoreInventoryCandidate(qFeat, cand.feat);
      if (!hit) continue;
      stockHits.push({
        id: cand.row.id,
        name: cand.row.name,
        spec: cleanDisplaySpec(cand.row.spec),
        category: cand.row.category || '',
        quantity: Number(cand.row.quantity),
        unit: cand.row.unit || '件',
        location: cand.row.location || '',
        updatedAt: cand.row.updatedAt || '',
        score: hit.score,
        level: hit.level,
        reason: hit.reason,
      });
    }
    stockHits.sort((a, b) => b.score - a.score || b.quantity - a.quantity);

    const transitHits = [];
    for (const cand of preparedTransit) {
      const hit = scoreInventoryCandidate(qFeat, cand.feat);
      if (!hit || hit.score < 75) continue;
      transitHits.push({
        itemId: cand.row.id,
        requestId: cand.row.requestId,
        requestTitle: cand.row.requestTitle || '',
        teamName: cand.row.teamName || '',
        applicantName: cand.row.applicantName || '',
        state: cand.row.state || '',
        name: cand.row.name,
        spec: cleanDisplaySpec(cand.row.spec),
        quantity: Number(cand.row.quantity),
        unit: cand.row.unit || '件',
        score: hit.score,
        reason: hit.reason,
      });
    }
    transitHits.sort((a, b) => b.score - a.score || b.quantity - a.quantity);

    const topStock = stockHits.slice(0, 5);
    const topTransit = transitHits.slice(0, 3);
    const totalStockQuantity = topStock
      .filter(m => m.level === 'exact')
      .reduce((sum, m) => sum + m.quantity, 0) || topStock.reduce((sum, m) => sum + m.quantity, 0);

    results.push({
      key,
      hasStock: topStock.length > 0,
      hasExactStock: topStock.some(m => m.level === 'exact'),
      totalStockQuantity,
      stockMatches: topStock,
      hasTransit: topTransit.length > 0,
      transitMatches: topTransit,
    });
  }

  return {
    results,
    matchedCount: results.filter(r => r.hasStock).length,
    exactCount: results.filter(r => r.hasExactStock).length,
  };
}
