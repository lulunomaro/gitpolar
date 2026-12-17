// Shared code scaffold parser & locked-framework validator.
// Pure ES module (no Node-only imports) so both backend and browser/Monaco share identical logic.

export const SCAFFOLD_LOCK_ERROR = '不允许修改出题人冻结的框架代码，请仅在可编辑空隙内编写代码。';
export const SCAFFOLD_INLINE_NEWLINE_ERROR = '行内代码空隙不允许换行，请在同一行内填写表达式或语句。';
export const MAX_SCAFFOLD_CODE_CHARS = 128 * 1024;

const INLINE_RE = /\/\*\[{2}\*\/([\s\S]*?)\/\*\]{2}\*\//g;
const BLOCK_RE = /^([ \t]*(?:\/\/|#)[ \t]*===[ \t]*EDIT START[ \t]*===[ \t]*\n)([\s\S]*?)(\n?)([ \t]*(?:\/\/|#)[ \t]*===[ \t]*EDIT END[ \t]*===[ \t]*)(?=\n|$)/gm;

export function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function parseScaffold(template) {
  const raw = normalizeNewlines(template);
  if (!raw) {
    return {
      hasLocks: false,
      slotCount: 0,
      parts: [''],
      slots: [],
      initialCode: '',
      slotRanges: [],
    };
  }

  const parts = [];
  const slots = [];
  let cursor = 0;

  while (cursor <= raw.length) {
    INLINE_RE.lastIndex = cursor;
    BLOCK_RE.lastIndex = cursor;
    const inlineMatch = INLINE_RE.exec(raw);
    const blockMatch = BLOCK_RE.exec(raw);

    let pick = null;
    if (inlineMatch && blockMatch) {
      pick = inlineMatch.index <= blockMatch.index ? { kind: 'inline', match: inlineMatch } : { kind: 'block', match: blockMatch };
    } else if (inlineMatch) {
      pick = { kind: 'inline', match: inlineMatch };
    } else if (blockMatch) {
      pick = { kind: 'block', match: blockMatch };
    } else {
      break;
    }

    const { kind, match } = pick;
    const prefix = raw.slice(cursor, match.index);

    if (kind === 'inline') {
      const defaultText = match[1] ?? '';
      if (parts.length === 0) {
        parts.push(prefix);
      } else {
        parts[parts.length - 1] += prefix;
      }
      slots.push({
        kind: 'inline',
        multiline: defaultText.includes('\n'),
        defaultText,
      });
      parts.push('');
      cursor = match.index + match[0].length;
    } else {
      const openLine = match[1];
      const defaultText = match[2] ?? '';
      const closeLine = `\n${match[4]}`;
      if (parts.length === 0) {
        parts.push(prefix + openLine);
      } else {
        parts[parts.length - 1] += prefix + openLine;
      }
      slots.push({
        kind: 'block',
        multiline: true,
        defaultText,
      });
      parts.push(closeLine);
      cursor = match.index + match[0].length;
    }
  }

  if (slots.length === 0) {
    return {
      hasLocks: false,
      slotCount: 0,
      parts: [raw],
      slots: [],
      initialCode: raw,
      slotRanges: [],
    };
  }

  parts[parts.length - 1] += raw.slice(cursor);

  // Build initialCode and initial slotRanges.
  let initialCode = parts[0];
  const slotRanges = [];
  for (let i = 0; i < slots.length; i++) {
    const startOffset = initialCode.length;
    initialCode += slots[i].defaultText;
    const endOffset = initialCode.length;
    slotRanges.push({
      startOffset,
      endOffset,
      multiline: slots[i].multiline,
      kind: slots[i].kind,
    });
    initialCode += parts[i + 1];
  }

  return {
    hasLocks: true,
    slotCount: slots.length,
    parts,
    slots,
    initialCode,
    slotRanges,
  };
}

export function validateAgainstScaffold(template, submittedCode) {
  const parsed = typeof template === 'object' && template && Array.isArray(template.parts)
    ? template
    : parseScaffold(template);
  const rawInput = String(submittedCode ?? '');
  if (rawInput.length > MAX_SCAFFOLD_CODE_CHARS) {
    return { valid: false, hasLocks: parsed.hasLocks, error: '代码体积超过上限（最大 128 KiB）。' };
  }
  const text = normalizeNewlines(rawInput);

  if (!parsed.hasLocks) {
    return {
      valid: true,
      hasLocks: false,
      text,
      slots: [],
      slotRanges: [],
    };
  }

  const { parts, slots } = parsed;
  const k = slots.length;
  const firstPart = parts[0];
  const lastPart = parts[k];

  if (!text.startsWith(firstPart) || !text.endsWith(lastPart)) {
    return { valid: false, hasLocks: true, error: SCAFFOLD_LOCK_ERROR };
  }

  const startOffset = firstPart.length;
  const endLimit = text.length - lastPart.length;
  if (endLimit < startOffset) {
    return { valid: false, hasLocks: true, error: SCAFFOLD_LOCK_ERROR };
  }

  if (k === 1) {
    const content = text.slice(startOffset, endLimit);
    if (!slots[0].multiline && content.includes('\n')) {
      return { valid: false, hasLocks: true, error: SCAFFOLD_INLINE_NEWLINE_ERROR };
    }
    return {
      valid: true,
      hasLocks: true,
      text,
      slots: [content],
      slotRanges: [{
        startOffset,
        endOffset: endLimit,
        multiline: slots[0].multiline,
        kind: slots[0].kind,
      }],
    };
  }

  // Precompute minimum suffix length of locked parts[i..k-1] before endLimit.
  const minRemLen = new Array(k + 1).fill(0);
  for (let i = k - 1; i >= 1; i--) {
    minRemLen[i] = minRemLen[i + 1] + parts[i].length;
  }

  const failed = new Set();
  const stride = endLimit + 2;
  let steps = 0;
  const MAX_STEPS = 4096;
  let sawInlineNewline = false;
  const ranges = new Array(k);

  function solve(partIdx, pos) {
    if (++steps > MAX_STEPS) return false;
    const key = partIdx * stride + pos;
    if (failed.has(key)) return false;

    const slotMeta = slots[partIdx - 1];
    const needle = parts[partIdx];
    const limitBySuffix = endLimit - minRemLen[partIdx];
    if (pos > limitBySuffix) {
      failed.add(key);
      return false;
    }

    let maxMatchPos = limitBySuffix;
    if (!slotMeta.multiline) {
      const nlIdx = text.indexOf('\n', pos);
      if (nlIdx !== -1 && nlIdx < maxMatchPos) {
        maxMatchPos = nlIdx;
      }
    }

    if (needle.length === 0) {
      ranges[partIdx - 1] = {
        startOffset: pos,
        endOffset: pos,
        multiline: slotMeta.multiline,
        kind: slotMeta.kind,
      };
      if (partIdx === k - 1) {
        const lastSlice = text.slice(pos, endLimit);
        if (!slots[k - 1].multiline && lastSlice.includes('\n')) {
          sawInlineNewline = true;
          failed.add(key);
          return false;
        }
        ranges[k - 1] = {
          startOffset: pos,
          endOffset: endLimit,
          multiline: slots[k - 1].multiline,
          kind: slots[k - 1].kind,
        };
        return true;
      }
      if (solve(partIdx + 1, pos)) return true;
      failed.add(key);
      return false;
    }

    let idx = text.indexOf(needle, pos);
    if (idx !== -1 && idx > maxMatchPos && !slotMeta.multiline) {
      sawInlineNewline = true;
    }
    while (idx !== -1 && idx <= maxMatchPos) {
      if (++steps > MAX_STEPS) return false;
      const nextPos = idx + needle.length;
      ranges[partIdx - 1] = {
        startOffset: pos,
        endOffset: idx,
        multiline: slotMeta.multiline,
        kind: slotMeta.kind,
      };
      if (partIdx === k - 1) {
        const lastSlice = text.slice(nextPos, endLimit);
        if (!slots[k - 1].multiline && lastSlice.includes('\n')) {
          sawInlineNewline = true;
        } else {
          ranges[k - 1] = {
            startOffset: nextPos,
            endOffset: endLimit,
            multiline: slots[k - 1].multiline,
            kind: slots[k - 1].kind,
          };
          return true;
        }
      } else if (solve(partIdx + 1, nextPos)) {
        return true;
      }
      idx = text.indexOf(needle, idx + 1);
    }

    failed.add(key);
    return false;
  }

  if (!solve(1, startOffset)) {
    return {
      valid: false,
      hasLocks: true,
      error: sawInlineNewline ? SCAFFOLD_INLINE_NEWLINE_ERROR : SCAFFOLD_LOCK_ERROR,
    };
  }

  return {
    valid: true,
    hasLocks: true,
    text,
    slots: ranges.map((r) => text.slice(r.startOffset, r.endOffset)),
    slotRanges: ranges,
  };
}

export function extractDisplayAndRanges(template, savedCode, { allowLegacyFallback = false } = {}) {
  const parsed = parseScaffold(template);
  const hasSaved = typeof savedCode === 'string';
  const rawSaved = hasSaved ? normalizeNewlines(savedCode) : '';

  if (!parsed.hasLocks) {
    return {
      hasLocks: false,
      slotCount: 0,
      text: hasSaved ? rawSaved : parsed.initialCode,
      slotRanges: [],
      matchedScaffold: true,
    };
  }

  if (hasSaved) {
    if (rawSaved) {
      const check = validateAgainstScaffold(parsed, rawSaved);
      if (check.valid) {
        return {
          hasLocks: true,
          slotCount: parsed.slotCount,
          text: check.text,
          slotRanges: check.slotRanges,
          matchedScaffold: true,
        };
      }
    }
    if (allowLegacyFallback) {
      return {
        hasLocks: false,
        slotCount: 0,
        text: rawSaved,
        slotRanges: [],
        matchedScaffold: false,
      };
    }
  }

  return {
    hasLocks: true,
    slotCount: parsed.slotCount,
    text: parsed.initialCode,
    slotRanges: parsed.slotRanges,
    matchedScaffold: true,
  };
}

export function isScaffoldCodeAnswered(template, savedCode) {
  const raw = normalizeNewlines(savedCode || '');
  if (!raw.trim()) return false;
  const parsed = parseScaffold(template);
  if (!parsed.hasLocks) return true;
  if (raw === parsed.initialCode) return false;
  const check = validateAgainstScaffold(parsed, raw);
  if (!check.valid) return true;
  return check.slots.some((slotVal, idx) => {
    const def = parsed.slots[idx]?.defaultText ?? '';
    return slotVal.trim().length > 0 && (def.trim().length === 0 || slotVal !== def);
  });
}
