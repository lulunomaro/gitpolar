// Interpret per-part supplier feedback. General prices, quantities, dimensions and order totals are not activity prices.
export function quoteVerdict(raw, activityPrice) {
  const value = String(raw ?? '').normalize('NFKC').trim();
  const cheap = '6[.,，]8(?:0)?(?![\\d.])(?:元)?';
  const negative = new RegExp(`(?:非|不(?:符合|满足|支持|享受|参与|适用|属于)|未(?:达到|满足|通过))[\\s的]*${cheap}|${cheap}[^，。；\\n]{0,6}(?:不符合|不支持|不适用)|不符合(?:上传|加工|活动)条件|无法加工|不可加工|加工受限|上传失败|解析失败|(?:不能|无法|不可|不)(?:参与|参加|享受)(?:此|该|本)?活动|不符合活动(?:范围|要求)|(?:检测|审图|加工)[：:\\s]*(?:NG|未通过)|(?:^|\\s)NG(?:$|[：:，\\s])`);
  if (negative.test(value)) return 'issue';
  if (new RegExp(`(?:符合|满足|适用|享受|属于)\\s*${cheap}|^${cheap}(?:活动件|打样件|件)$`).test(value)) return 'pass';
  const stated = value.match(/(?:活动单价|打样单价|活动价)\s*[:：¥￥]?\s*[¥￥]?\s*(\d+(?:\.\d{1,2})?)(?![\d.])/);
  const price = String(activityPrice ?? '').trim() || stated?.[1] || '';
  if (!/^\d+(?:\.\d{1,2})?$/.test(price) || Number(price) <= 0) return 'pending';
  return Math.round(Number(price) * 100) === 680 ? 'pass' : 'issue';
}
