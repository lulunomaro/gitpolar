/**
 * Pure text/HEX/UTF-8/ASCII/Latin-1/UTF-16LE encoding, line framing, timestamp formatting,
 * and null-safe HTML escaping (delegating to shared ui/core/escape.js).
 */

import { esc } from '../../ui/core/escape.js';
import { HIGH_RES_TIME_EPOCH_MS, MAX_RX_OPEN_EVENT_BYTES } from './constants.js';

export const escapeHtml = esc;

export function escapeRegex(text) {
  return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function clamp(num, min, max) {
  return Math.min(max, Math.max(min, num));
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(total / 3600)).padStart(2, '0');
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

export function nowPreciseMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return HIGH_RES_TIME_EPOCH_MS + performance.now();
  }
  return Date.now();
}

export function normalizeTimestampMs(value, fallback = nowPreciseMs()) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

export function formatStamp(ts) {
  const date = new Date(normalizeTimestampMs(ts));
  const tenths = Math.floor(date.getMilliseconds() / 100);
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}:${date.getSeconds().toString().padStart(2, '0')}.${tenths}`;
}

export function formatTimelineClock(ms) {
  const total = Math.max(0, Math.floor(ms));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const millis = total % 1000;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

export function formatFileTimestamp(ts) {
  const date = new Date(normalizeTimestampMs(ts));
  const pad2 = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

export function sanitizeFileStem(name, fallback = 'timeline') {
  const normalized = String(name || '').trim().replace(/[\\/:*?"<>|]/g, '_');
  return normalized || fallback;
}

export function formatReadableTimestamp(ts) {
  const date = new Date(normalizeTimestampMs(ts));
  const pad2 = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function bytesToHex(bytes) {
  return Array.from(bytes || []).map((value) => value.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

export function bytesToCompactHex(bytes) {
  return bytesToHex(bytes).replace(/\s+/g, '');
}

export function formatBytesToHex(bytes, maxBytes = 256) {
  if (!bytes || !bytes.length) return '';
  const slice = bytes.length > maxBytes ? bytes.slice(0, maxBytes) : bytes;
  const out = [];
  for (let i = 0; i < slice.length; i += 1) {
    out.push((slice[i] & 0xff).toString(16).toUpperCase().padStart(2, '0'));
  }
  return out.join(' ');
}

export function normalizeHexString(input) {
  return String(input || '').replace(/0x/gi, ' ').replace(/[^0-9a-fA-F]/g, ' ').trim();
}

export function parseHexString(input) {
  const normalized = normalizeHexString(String(input || ''));
  if (!normalized) return new Uint8Array();
  const parts = normalized.split(/\s+/).filter(Boolean);
  const values = [];
  for (const part of parts) {
    if (part.length > 2) {
      for (let i = 0; i < part.length; i += 2) {
        const piece = part.slice(i, i + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(piece)) {
          throw new Error(`非法 HEX 字节: ${piece}`);
        }
        values.push(parseInt(piece, 16));
      }
      continue;
    }
    if (!/^[0-9a-fA-F]{1,2}$/.test(part)) {
      throw new Error(`非法 HEX 字节: ${part}`);
    }
    values.push(parseInt(part, 16));
  }
  return Uint8Array.from(values);
}

export function safeHexBytes(value) {
  try {
    return Array.from(parseHexString(value));
  } catch {
    return [];
  }
}

export function appendLineEnding(bytes, newlineMode) {
  const suffix = newlineMode === 'r' ? [0x0d] : newlineMode === 'n' ? [0x0a] : [0x0d, 0x0a];
  const merged = new Uint8Array(bytes.length + suffix.length);
  merged.set(bytes, 0);
  merged.set(suffix, bytes.length);
  return merged;
}

export function newlineText(mode) {
  if (mode === 'r') return '\r';
  if (mode === 'n') return '\n';
  return '\r\n';
}

export function normalizeTextLineEndings(text, newlineMode) {
  return String(text ?? '').replace(/\r\n|\r|\n/g, newlineText(newlineMode));
}

export function normalizeEncodingLabel(encoding) {
  const enc = String(encoding || 'utf-8').toLowerCase();
  if (enc === 'utf8') return 'utf-8';
  if (enc === 'iso-8859-1' || enc === 'iso8859-1') return 'latin1';
  if (enc === 'utf16le' || enc === 'utf-16') return 'utf-16le';
  return enc;
}

export function isUtf16LeEncoding(encoding) {
  return normalizeEncodingLabel(encoding) === 'utf-16le';
}

export function decodeBytes(bytes, encoding) {
  const enc = normalizeEncodingLabel(encoding);
  const source = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
  // latin1 / ascii 自行解码：TextDecoder('latin1'|'ascii') 等价于 windows-1252，
  // 与下方自定义编码器在 0x80–0x9F 段不一致，这里统一为严格语义
  if (enc === 'latin1') {
    let out = '';
    for (let index = 0; index < source.length; index += 1) {
      out += String.fromCharCode(source[index]);
    }
    return out;
  }
  if (enc === 'ascii') {
    let out = '';
    for (let index = 0; index < source.length; index += 1) {
      const byte = source[index];
      out += byte <= 0x7f ? String.fromCharCode(byte) : '\uFFFD';
    }
    return out;
  }
  try {
    return new TextDecoder(enc).decode(source);
  } catch {
    return new TextDecoder('utf-8').decode(source);
  }
}

export function encodeText(text, encoding) {
  const value = String(text || '');
  const enc = normalizeEncodingLabel(encoding);
  if (enc === 'ascii') {
    // 严格 US-ASCII：超出 7 位的字符替换为 '?'，不再静默掩码成错误字节
    return Uint8Array.from(Array.from(value).map((char) => {
      const code = char.codePointAt(0) || 0;
      return code <= 0x7f ? code : 0x3f;
    }));
  }
  if (enc === 'latin1') {
    // ISO-8859-1：超出 0xFF 的字符替换为 '?'，与解码方向保持一致
    return Uint8Array.from(Array.from(value).map((char) => {
      const code = char.codePointAt(0) || 0;
      return code <= 0xff ? code : 0x3f;
    }));
  }
  if (enc === 'utf-16le') {
    const buffer = new Uint8Array(value.length * 2);
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      buffer[index * 2] = code & 0xff;
      buffer[index * 2 + 1] = code >> 8;
    }
    return buffer;
  }
  return new TextEncoder().encode(value);
}

export function encodeBase64Utf8(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary);
}

export function decodeBase64Utf8(text) {
  const binary = atob(String(text ?? ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export function sanitizeHexInputValue(value) {
  return String(value || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
}

export function formatHexInputDisplay(raw) {
  const groups = String(raw || '').match(/.{1,2}/g);
  return groups ? groups.join(' ') : '';
}

export function bytesToRawHex(bytes) {
  return sanitizeHexInputValue(bytesToHex(bytes));
}

export function textToRawHexWithEncoding(text, encoding = 'utf-8') {
  return bytesToRawHex(encodeText(String(text || ''), encoding));
}

export function rawHexToTextWithEncoding(raw, encoding = 'utf-8') {
  const normalized = sanitizeHexInputValue(raw);
  if (!normalized) return '';
  try {
    return decodeBytes(parseHexString(normalized), encoding);
  } catch {
    return '';
  }
}

export function preservedRawHexAttrs(raw, displayText) {
  const normalized = sanitizeHexInputValue(raw);
  if (!normalized) return '';
  return ` data-raw-hex="${escapeHtml(normalized)}" data-preserved-text="${escapeHtml(displayText)}"`;
}

export function countHexCharsBefore(text, index) {
  if (index <= 0) return 0;
  return sanitizeHexInputValue(String(text || '').slice(0, index)).length;
}

export function getDisplayCaretFromRawIndex(rawIndex) {
  if (rawIndex <= 0) return 0;
  return rawIndex + Math.floor((rawIndex - 1) / 2);
}

export function looksLikeHexDisplayValue(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  if (!/^[0-9a-fA-FxX\s,;:_-]+$/.test(text)) return false;
  return sanitizeHexInputValue(text).length > 0;
}

export function normalizeSendOptions(sendOptions = {}, fallbackSettings = {}) {
  const base = fallbackSettings || {};
  return {
    sendMode: sendOptions.sendMode === 'hex' ? 'hex' : 'ascii',
    textEncoding: sendOptions.textEncoding || base.textEncoding || 'utf-8',
    appendNewline: typeof sendOptions.appendNewline === 'boolean'
      ? sendOptions.appendNewline
      : Boolean(base.appendNewline),
    newlineMode: ['r', 'n', 'rn'].includes(sendOptions.newlineMode)
      ? sendOptions.newlineMode
      : (['r', 'n', 'rn'].includes(base.newlineMode) ? base.newlineMode : 'rn'),
  };
}

export function buildPayloadFrame(payload, sendOptions = {}, fallbackSettings = {}) {
  const displayTextOverride = typeof sendOptions?.displayTextOverride === 'string'
    ? sendOptions.displayTextOverride
    : null;
  const options = normalizeSendOptions(sendOptions, fallbackSettings);
  let bytes;
  let displayText = String(payload ?? '');
  if (options.sendMode === 'hex') {
    bytes = parseHexString(displayText);
    displayText = displayTextOverride ?? bytesToHex(bytes);
  } else {
    const normalizedText = normalizeTextLineEndings(displayText, options.newlineMode);
    bytes = encodeText(normalizedText, options.textEncoding);
    displayText = displayTextOverride ?? displayText;
  }
  if (options.appendNewline) {
    bytes = appendLineEnding(bytes, options.newlineMode);
  }
  return { bytes, displayText, options };
}

export function bytesContainSequence(sourceBytes, expectedBytes) {
  const source = Array.from(sourceBytes || []).map((value) => Number(value) & 0xFF);
  const pattern = Array.from(expectedBytes || []).map((value) => Number(value) & 0xFF);
  if (!pattern.length || pattern.length > source.length) return false;
  const maxStart = source.length - pattern.length;
  for (let start = 0; start <= maxStart; start += 1) {
    let matched = true;
    for (let index = 0; index < pattern.length; index += 1) {
      if (source[start + index] !== pattern[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

export function bytesEqualSequence(sourceBytes, expectedBytes) {
  const source = Array.from(sourceBytes || []).map((value) => Number(value) & 0xFF);
  const pattern = Array.from(expectedBytes || []).map((value) => Number(value) & 0xFF);
  return source.length === pattern.length && source.every((value, index) => value === pattern[index]);
}

export function parseReceiveHexBytes(value) {
  try {
    return Array.from(parseHexString(value));
  } catch {
    return [];
  }
}

export function normalizeRxSegmentText(text) {
  return String(text ?? '').replace(/\r\n|\r|\n$/, '');
}

// 合并两个字节串（用于把上一 chunk 遗留的未完成字节拼到下一次读取前面）
export function concatRxBytes(head, tail) {
  const a = head instanceof Uint8Array ? head : Uint8Array.from(head || []);
  const b = tail instanceof Uint8Array ? tail : Uint8Array.from(tail || []);
  if (!a.length) return b;
  if (!b.length) return a;
  const merged = new Uint8Array(a.length + b.length);
  merged.set(a, 0);
  merged.set(b, a.length);
  return merged;
}

// 本段末尾未完成的多字节序列所占字节数：需携带到下次读取合并解码，否则产生 U+FFFD
export function getIncompleteRxTailLength(bytes, encoding) {
  const length = bytes?.length || 0;
  if (!length) return 0;
  const enc = String(encoding || 'utf-8').toLowerCase();
  if (enc === 'utf-16le' || enc === 'utf-16' || enc === 'utf16le') {
    return length % 2 === 1 ? 1 : 0;
  }
  if (enc !== 'utf-8' && enc !== 'utf8') return 0;
  let continuations = 0;
  let index = length - 1;
  while (index >= 0 && bytes[index] >= 0x80 && bytes[index] <= 0xbf) {
    continuations += 1;
    index -= 1;
  }
  if (index < 0) return 0;
  const lead = bytes[index];
  let expected = 0;
  if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
  else return 0;
  const available = continuations + 1;
  return available < expected ? available : 0;
}

export function forEachRxDisplayChunk(segmentBytes, handler, encoding = 'utf-8') {
  const bytes = segmentBytes instanceof Uint8Array ? segmentBytes : Uint8Array.from(segmentBytes || []);
  if (!bytes.length) return;
  const segmentCount = Math.max(1, Math.ceil(bytes.length / MAX_RX_OPEN_EVENT_BYTES));
  let segmentIndex = 0;
  let offset = 0;
  while (offset < bytes.length) {
    let end = Math.min(bytes.length, offset + MAX_RX_OPEN_EVENT_BYTES);
    // 切片边界回退到字符起点，避免多字节字符被切断后分别解码成 U+FFFD
    if (end < bytes.length) {
      let guard = 0;
      while (end > offset && guard < 8) {
        const tailLength = getIncompleteRxTailLength(bytes.subarray(offset, end), encoding);
        if (tailLength === 0) break;
        end -= tailLength;
        guard += 1;
      }
      if (end <= offset) {
        end = Math.min(bytes.length, offset + MAX_RX_OPEN_EVENT_BYTES);
      }
    }
    handler(bytes.slice(offset, end), segmentIndex, segmentCount);
    offset = end;
    segmentIndex += 1;
  }
}

// 编码感知地识别行终止符：UTF-16LE 按 2 字节码元判断，返回 { endIndex, loneCR } 或 null
export function getRxLineTerminator(source, index, encoding) {
  if (isUtf16LeEncoding(encoding)) {
    if (index + 1 >= source.length) return null;
    const codeUnit = source[index] | (source[index + 1] << 8);
    if (codeUnit === 0x000a) return { endIndex: index + 2, loneCR: false };
    if (codeUnit === 0x000d) {
      const hasLf = index + 3 < source.length && source[index + 2] === 0x0a && source[index + 3] === 0x00;
      return { endIndex: hasLf ? index + 4 : index + 2, loneCR: !hasLf };
    }
    return null;
  }
  const value = source[index];
  if (value === 0x0d) {
    const hasLf = index + 1 < source.length && source[index + 1] === 0x0a;
    return { endIndex: hasLf ? index + 2 : index + 1, loneCR: !hasLf };
  }
  if (value === 0x0a) return { endIndex: index + 1, loneCR: false };
  return null;
}

// 上一 chunk 以孤立 CR 收尾时，下一 chunk 开头需跳过的 LF 字节数
export function getRxLeadingLfSkip(source, encoding) {
  if (isUtf16LeEncoding(encoding)) {
    return (source.length >= 2 && source[0] === 0x0a && source[1] === 0x00) ? 2 : 0;
  }
  return source[0] === 0x0a ? 1 : 0;
}

// 将一段接收字节按行切分（实时与回放两条路径共用，避免逻辑漂移）
export function segmentRxSource(source, encoding, carry) {
  const step = isUtf16LeEncoding(encoding) ? 2 : 1;
  const lines = [];
  let tail = null;
  let segmentStart = 0;
  let index = 0;
  if (carry.pendingCR) {
    carry.pendingCR = false;
    const skip = getRxLeadingLfSkip(source, encoding);
    if (skip) {
      index = skip;
      segmentStart = skip;
    }
  }
  while (index < source.length) {
    const terminator = getRxLineTerminator(source, index, encoding);
    if (terminator) {
      const segmentBytes = source.slice(segmentStart, terminator.endIndex);
      if (segmentBytes.length) lines.push(segmentBytes);
      carry.pendingCR = terminator.loneCR && terminator.endIndex === source.length;
      index = terminator.endIndex;
      segmentStart = terminator.endIndex;
      continue;
    }
    index += step;
  }
  if (segmentStart < source.length) {
    tail = source.slice(segmentStart);
  }
  return { lines, tail };
}
