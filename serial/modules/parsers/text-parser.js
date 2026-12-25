/**
 * Pure text protocol parser: relaxed JSON flattening, template rule matching,
 * and automatic key/value rule inference from consecutive RX lines.
 */

import { AUTO_RULE_NUMERIC_SOURCE, STABLE_TEXT_NAME_WINDOW } from '../constants.js';
import { escapeHtml, escapeRegex } from '../encoding.js';

export function parseRelaxedJson(text) {
  const source = String(text || '').trim();
  if (!source) return null;
  try {
    return JSON.parse(source);
  } catch {}
  try {
    const withQuotedKeys = source
      .replace(/([{,]\s*)([A-Za-z_][\w.-]*)(\s*:)/g, '$1"$2"$3')
      .replace(/'/g, '"');
    return JSON.parse(withQuotedKeys);
  } catch {}
  return null;
}

export function flattenObject(obj, prefix = '', target = {}) {
  Object.entries(obj || {}).forEach(([key, value]) => {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (typeof item === 'number') {
          target[`${nextKey}[${index}]`] = item;
        } else if (item && typeof item === 'object') {
          flattenObject(item, `${nextKey}[${index}]`, target);
        }
      });
    } else if (value && typeof value === 'object') {
      flattenObject(value, nextKey, target);
    } else {
      target[nextKey] = value;
    }
  });
  return target;
}

// 解析规则只允许单行：换行在入口处清掉，不参与解析
export function normalizeTextRule(ruleText) {
  return String(ruleText ?? '').replace(/[\r\n]+/g, '');
}

export function tokenizeTemplateRule(ruleText) {
  const source = normalizeTextRule(ruleText);
  const segments = [];
  const matcher = /\/(name|int|float)(\d+)/g;
  let lastIndex = 0;
  let match;
  while ((match = matcher.exec(source)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'literal', value: source.slice(lastIndex, match.index) });
    }
    segments.push({
      type: 'tag',
      kind: match[1],
      index: Number(match[2]),
      raw: match[0],
    });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < source.length) {
    segments.push({ type: 'literal', value: source.slice(lastIndex) });
  }
  return segments;
}

export function renderTextRuleOverlayHtml(sourceText) {
  const segments = tokenizeTemplateRule(sourceText);
  return segments.length
    ? segments.map((segment) => {
        if (segment.type === 'tag') {
          return `<span class="text-rule-tag kind-${escapeHtml(segment.kind)}">${escapeHtml(segment.raw)}</span>`;
        }
        return escapeHtml(segment.value);
      }).join('')
    : '<span class="panel-subtitle">/name0=/float0,/name1=/int0;</span>';
}

export function isAutoRuleFloatToken(token) {
  return /^[+-]?(?:\d+\.\d+|\d+\.|\.\d+)$/.test(String(token || ''));
}

export function isAutoRuleIntToken(token) {
  return /^[+-]?\d+$/.test(String(token || ''));
}

export function isAutoRuleNameToken(token) {
  return /^[\p{L}\p{N}](?:[\p{L}\p{N}_-]|[ \t]+(?=[\p{L}]))*$/u.test(String(token || ''));
}

export function getAutoRuleValueKind(previousValue, currentValue) {
  const previous = String(previousValue || '');
  const current = String(currentValue || '');
  if (isAutoRuleFloatToken(previous) || isAutoRuleFloatToken(current)) return 'float';
  if (isAutoRuleIntToken(previous) && isAutoRuleIntToken(current)) return 'int';
  if (isAutoRuleNameToken(previous) && isAutoRuleNameToken(current)) return 'name';
  return '';
}

// 紧跟数值（可隔空格）且后面不是分隔符的字母是单位（3.316V、1500 rpm），并回字面量
export function isAutoRuleNumericValueSegment(segment) {
  return Boolean(segment && segment.type === 'value' && (segment.kind === 'int' || segment.kind === 'float'));
}

export function isAutoRuleUnitAfterNumeric(segments) {
  const previous = segments[segments.length - 1];
  if (!previous) return false;
  if (isAutoRuleNumericValueSegment(previous)) return true;
  if (previous.type === 'literal' && /^[ \t]+$/.test(previous.value)) {
    return isAutoRuleNumericValueSegment(segments[segments.length - 2]);
  }
  return false;
}

export function tokenizeAutoRuleFrame(text) {
  const source = String(text || '');
  const matcher = /[+-]?(?:\d+\.\d+|\d+\.|\.\d+|\d+)|[\p{L}\p{N}](?:[\p{L}\p{N}_-]|[ \t]+(?=[\p{L}]))*/gu;
  const segments = [];
  let lastIndex = 0;
  let match;
  while ((match = matcher.exec(source)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'literal', value: source.slice(lastIndex, match.index) });
    }
    const value = match[0];
    const numericKind = isAutoRuleFloatToken(value) ? 'float' : isAutoRuleIntToken(value) ? 'int' : '';
    const followedByLabelSeparator = /^[ \t]*[=:：]/.test(source.slice(match.index + value.length));
    if (!numericKind && !followedByLabelSeparator && isAutoRuleUnitAfterNumeric(segments)) {
      const previous = segments[segments.length - 1];
      if (previous.type === 'literal') previous.value += value;
      else segments.push({ type: 'literal', value });
    } else {
      segments.push({
        type: 'value',
        kind: numericKind || 'name',
        value,
      });
    }
    lastIndex = match.index + value.length;
  }
  if (lastIndex < source.length) {
    segments.push({ type: 'literal', value: source.slice(lastIndex) });
  }
  return segments;
}

export function autoRuleShapesMatch(previousSegments, currentSegments) {
  if (previousSegments.length !== currentSegments.length) return false;
  for (let index = 0; index < previousSegments.length; index += 1) {
    const previous = previousSegments[index];
    const current = currentSegments[index];
    if (previous.type !== current.type) return false;
    if (previous.type === 'literal' && previous.value !== current.value) return false;
    if (previous.type === 'value' && !getAutoRuleValueKind(previous.value, current.value)) return false;
  }
  return true;
}

export function isAutoRuleDynamicNameSeparator(text) {
  // 字段名与值之间的分隔符：'='、':' 或全角 '：'
  return /^[\s]*[=:：][\s]*$/.test(String(text || ''));
}

export function getAutoRuleNameValuePairs(segments) {
  const pairs = [];
  let index = 0;
  while (index < segments.length) {
    // 字段间可跳过任意固定字面量（单位、逗号、空格），但不能吃掉 name 与值的分隔符
    if (segments[index]?.type === 'literal' && !isAutoRuleDynamicNameSeparator(segments[index].value)) {
      index += 1;
      continue;
    }
    const name = segments[index];
    const separator = segments[index + 1];
    const value = segments[index + 2];
    if (
      !name || name.type !== 'value' || name.kind !== 'name'
      || !separator || separator.type !== 'literal' || !isAutoRuleDynamicNameSeparator(separator.value)
      || !value || value.type !== 'value' || (value.kind !== 'int' && value.kind !== 'float')
    ) {
      return [];
    }
    pairs.push({ name, separator, value, valueIndex: index + 2 });
    index += 3;
  }
  return pairs;
}

export function buildAutoDetectedNameValuePairRule(previousSegments, currentSegments, changedIndexes) {
  const previousPairs = getAutoRuleNameValuePairs(previousSegments);
  const currentPairs = getAutoRuleNameValuePairs(currentSegments);
  if (currentPairs.length < 2 || previousPairs.length !== currentPairs.length) return '';
  let hasChangedValue = false;
  let valueKind = 'int';
  for (let index = 0; index < currentPairs.length; index += 1) {
    const previous = previousPairs[index];
    const current = currentPairs[index];
    if (previous.name.value !== current.name.value) return '';
    if (!getAutoRuleValueKind(previous.value.value, current.value.value)) return '';
    if (current.value.kind === 'float' || previous.value.kind === 'float') valueKind = 'float';
    if (changedIndexes.has(current.valueIndex)) hasChangedValue = true;
  }
  // 用实际观察到的分隔符生成规则，单字段行才能走严格正则并带出字段名
  const separatorText = currentPairs[0]?.separator?.value || '=';
  return hasChangedValue ? `/name0${separatorText}/${valueKind}0` : '';
}

export function shouldPromoteStableAutoRuleName(segments, index, changedIndexes) {
  const segment = segments[index];
  if (!segment || segment.type !== 'value' || segment.kind !== 'name' || !isAutoRuleNameToken(segment.value)) return false;
  const nextLiteral = segments[index + 1];
  if (!nextLiteral || nextLiteral.type !== 'literal' || !isAutoRuleDynamicNameSeparator(nextLiteral.value)) return false;
  for (let nextIndex = index + 2; nextIndex < segments.length; nextIndex += 1) {
    const next = segments[nextIndex];
    if (next.type === 'literal' && /[,;，；\r\n]/.test(next.value)) return false;
    if (next.type === 'value') return changedIndexes.has(nextIndex);
  }
  return false;
}

export function buildAutoDetectedRuleFromPair(previous, current) {
  const previousSegments = tokenizeAutoRuleFrame(previous);
  const currentSegments = tokenizeAutoRuleFrame(current);
  if (!autoRuleShapesMatch(previousSegments, currentSegments)) return '';
  const changedIndexes = new Set();
  for (let index = 0; index < currentSegments.length; index += 1) {
    if (currentSegments[index].type === 'value' && currentSegments[index].value !== previousSegments[index].value) {
      changedIndexes.add(index);
    }
  }
  if (!changedIndexes.size) return '';
  const pairRule = buildAutoDetectedNameValuePairRule(previousSegments, currentSegments, changedIndexes);
  if (pairRule) return pairRule;
  // 编号与 name 对齐：name 与其后的数值共用同一字段序号，数值用掉才推进
  let fieldCursor = 0;
  return currentSegments.map((segment, index) => {
    if (segment.type === 'literal') return segment.value;
    const promoteStableName = !changedIndexes.has(index)
      && shouldPromoteStableAutoRuleName(currentSegments, index, changedIndexes);
    if (!changedIndexes.has(index) && !promoteStableName) return segment.value;
    const kind = promoteStableName
      ? 'name'
      : getAutoRuleValueKind(previousSegments[index].value, segment.value);
    if (!kind) return segment.value;
    const tagIndex = fieldCursor;
    if (kind !== 'name') fieldCursor += 1;
    return `/${kind}${tagIndex}`;
  }).join('');
}

export function buildAutoDetectedRule(events, getEventDisplayText = (event) => String(event?.rawText || event?.text || '')) {
  // 只取 RX：解析只处理 RX，算上 TX 会出现「按钮可用但解析不出结果」
  const candidates = (events || [])
    .filter((event) => event.direction === 'rx')
    .map((event) => getEventDisplayText(event).trim())
    .filter(Boolean)
    .slice(-12);
  if (candidates.length < 2) {
    return {
      rule: '',
      hint: '需要至少两行接收数据（以换行结尾）才能自动识别',
    };
  }
  for (let index = candidates.length - 1; index > 0; index -= 1) {
    const rule = buildAutoDetectedRuleFromPair(candidates[index - 1], candidates[index]);
    if (rule) {
      return { rule, hint: '' };
    }
  }
  return {
    rule: '',
    hint: '最近这些行的结构不一致，或数值没有发生变化，无法自动识别；可手动编写规则',
  };
}

export function deriveTemplatePlaceholders(segments) {
  const placeholders = [];
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment.type !== 'tag') continue;
    placeholders.push({ key: `${segment.kind}${segment.index}`, value: '-' });
  }
  return placeholders;
}

export function getSuffixBoundKey(groups, values, group, fallbackKey) {
  const matchingName = groups.find((g) => g.kind === 'name' && g.index === group.index);
  if (matchingName) {
    const nameText = String(values?.[matchingName.raw] || '').trim();
    if (nameText) return nameText;
  }
  return fallbackKey;
}

export function getConfiguredTextFields(segments) {
  const fields = [];
  (segments || []).forEach((segment) => {
    if (segment.type !== 'tag') return;
    if (segment.kind !== 'name') {
      const hasMatchingName = segments.some((s) => s.type === 'tag' && s.kind === 'name' && s.index === segment.index);
      if (hasMatchingName) return;
    }
    fields.push({
      key: `parsed.${segment.kind}${segment.index}`,
      type: segment.kind === 'name' ? 'text' : 'numeric',
    });
  });
  return fields;
}

export function mergeAvailableFields(configuredFields, runtimeFieldTypes) {
  const merged = new Map();
  (configuredFields || []).forEach((field) => {
    if (!field?.key) return;
    merged.set(field.key, field.type || 'numeric');
  });
  (runtimeFieldTypes instanceof Map ? Array.from(runtimeFieldTypes.entries()) : []).forEach(([key, type]) => {
    if (!key) return;
    merged.set(key, type || 'numeric');
  });
  return Array.from(merged.entries()).map(([key, type]) => ({ key, type }));
}

export function buildTemplateRegex(segments) {
  let groupIndex = 0;
  const groups = [];
  const pattern = segments.map((segment) => {
    if (segment.type === 'literal') {
      return escapeRegex(segment.value);
    }
    groupIndex += 1;
    groups.push({ groupIndex, kind: segment.kind, index: segment.index, raw: segment.raw });
    if (segment.kind === 'int' || segment.kind === 'float') {
      return '(' + AUTO_RULE_NUMERIC_SOURCE + ')';
    }
    return '([\\p{L}\\p{N}](?:[\\p{L}\\p{N}_-]|[ \\t]+(?=[\\p{L}]))*)?';
  }).join('');
  return {
    regex: new RegExp(`^${pattern}$`, 'u'),
    groups,
  };
}

export function buildTemplateValuePairs(groups, values) {
  const cards = [];
  const mappedValues = {};
  groups.forEach((group) => {
    const value = values[group.raw];
    if (group.kind === 'name') {
      const hasMatchingValue = groups.some((g) => g.kind !== 'name' && g.index === group.index);
      if (!hasMatchingValue && value != null && value !== '') {
        const nameKey = `${group.kind}${group.index}`;
        cards.push({ key: nameKey, value });
        mappedValues[nameKey] = value;
      }
      return;
    }
    const key = getSuffixBoundKey(groups, values, group, `${group.kind}${group.index}`);
    cards.push({ key, value });
    mappedValues[key] = value;
  });
  return {
    cards,
    values: mappedValues,
  };
}

export function convertTemplateValue(kind, raw) {
  // int 也走数值解析：统一匹配后 /intN 同样可能收到带小数点的值
  if (kind === 'int' || kind === 'float') {
    const value = Number.parseFloat(raw);
    return Number.isFinite(value) ? value : raw;
  }
  return raw;
}

export function parseRepeatedTemplateNameValuePairs(source, groups) {
  if (groups.length !== 2 || groups[0].kind !== 'name' || !['int', 'float'].includes(groups[1].kind)) return null;
  const valuePattern = '(' + AUTO_RULE_NUMERIC_SOURCE + ')';
  const pairRegex = new RegExp(`([\\p{L}\\p{N}](?:[\\p{L}\\p{N}_-]|[ \\t]+(?=[\\p{L}]))*)\\s*[=:：]\\s*${valuePattern}`, 'gu');
  const cards = [];
  const values = {};
  let match;
  while ((match = pairRegex.exec(source)) !== null) {
    const key = String(match[1] || '').trim();
    if (!key) continue;
    const value = convertTemplateValue(groups[1].kind, match[2]);
    cards.push({ key, value });
    values[key] = value;
  }
  return cards.length ? { cards, values } : null;
}

export function applyTemplateRule(text, ruleText) {
  const segments = tokenizeTemplateRule(ruleText);
  if (!segments.some((segment) => segment.type === 'tag')) {
    return null;
  }
  const { regex, groups } = buildTemplateRegex(segments);
  // 换行不参与解析：单行数据本不该带换行，这里再兜底清一次
  const source = String(text || '').replace(/[\r\n]+/g, '').trim();
  const matched = source.match(regex);
  const values = {};
  const parseMatch = (matchResult) => {
    groups.forEach((group) => {
      values[group.raw] = convertTemplateValue(group.kind, matchResult[group.groupIndex] || '');
    });
    return buildTemplateValuePairs(groups, values);
  };
  if (matched) {
    const result = parseMatch(matched);
    return {
      values: result.values,
      cards: result.cards,
      segments,
    };
  }
  const repeatedResult = parseRepeatedTemplateNameValuePairs(source, groups);
  if (repeatedResult) {
    return {
      values: repeatedResult.values,
      cards: repeatedResult.cards,
      segments,
    };
  }
  // 两档都不命中即视为本行不匹配：宽松兜底会忽略字面量、把数值错配到别的字段
  return null;
}

export function parseTextSample(sample, ruleText) {
  const sourceText = sample.rawText || sample.text || '';
  if (!sourceText) return null;
  if (ruleText) {
    return applyTemplateRule(sourceText, ruleText);
  }
  const jsonObject = parseRelaxedJson(sourceText);
  if (jsonObject && typeof jsonObject === 'object') {
    const flat = flattenObject(jsonObject);
    return {
      cards: Object.entries(flat).map(([key, value]) => ({ key, value })),
      values: flat,
    };
  }
  return null;
}

export function trackStableTextNames(runtime, presentNames) {
  if (!Array.isArray(runtime.textNameWindow)) runtime.textNameWindow = [];
  runtime.textNameWindow.push(presentNames instanceof Set ? presentNames : new Set());
  while (runtime.textNameWindow.length > STABLE_TEXT_NAME_WINDOW) runtime.textNameWindow.shift();
  const win = runtime.textNameWindow;
  // 只有一行时不能算稳定（否则一接上就全部可勾选）
  const stable = win.length >= 2 ? new Set(win[0]) : new Set();
  if (win.length >= 2) {
    for (let i = 1; i < win.length; i += 1) {
      stable.forEach((name) => {
        if (!win[i].has(name)) stable.delete(name);
      });
    }
  }
  runtime.stableTextNames = stable;
  return stable;
}
