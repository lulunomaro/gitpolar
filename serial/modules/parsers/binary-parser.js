/**
 * Pure binary schema parser: Float16/UFloat16 decoding, SUM8 checksum verification,
 * frame synchronization, and configured field enumeration.
 */

import { BINARY_DATA_TYPES } from '../constants.js';
import { bytesToCompactHex, escapeHtml, safeHexBytes } from '../encoding.js';

export function getBinaryTypeMeta(type) {
  return BINARY_DATA_TYPES.find((item) => item.value === type) || BINARY_DATA_TYPES[0];
}

export function getBinaryDefaultName(type, index) {
  if (type === 'bool8') return `bool${index}`;
  if (String(type).startsWith('float')) return `float${index}`;
  if (String(type).startsWith('int')) return `int${index}`;
  if (String(type).startsWith('uint')) return `uint${index}`;
  return `data${index}`;
}

export function buildBinaryTypeOptions(selectedType) {
  return BINARY_DATA_TYPES
    .map((item) => `<option value="${item.value}" ${item.value === selectedType ? 'selected' : ''}>${escapeHtml(item.label)}</option>`)
    .join('');
}

export function getConfiguredBinaryFields(schema) {
  const fields = [];
  let dataIndex = 0;
  (schema || []).forEach((row) => {
    if (row.kind === 'data') {
      const name = String(row.name || getBinaryDefaultName(row.dataType, dataIndex)).trim()
        || getBinaryDefaultName(row.dataType, dataIndex);
      if (row.dataType === 'bool8') {
        fields.push({ key: `parsed.${name}`, type: 'text' });
        for (let bit = 0; bit < 8; bit += 1) {
          fields.push({ key: `parsed.${name}.${bit}`, type: 'numeric' });
        }
      } else {
        fields.push({ key: `parsed.${name}`, type: 'numeric' });
      }
      dataIndex += 1;
    } else if (row.kind === 'checksum') {
      const checksumName = String(row.name || 'checksum').trim() || 'checksum';
      fields.push({ key: `parsed.${checksumName}`, type: 'numeric' });
    }
  });
  return fields;
}

export function decodeFloat16Bits(bits) {
  const sign = (bits & 0x8000) ? -1 : 1;
  const exponent = (bits >> 10) & 0x1F;
  const fraction = bits & 0x03FF;
  if (exponent === 0) {
    if (fraction === 0) return sign * 0;
    return sign * Math.pow(2, -14) * (fraction / 1024);
  }
  if (exponent === 0x1F) {
    if (fraction === 0) return sign * Infinity;
    return Number.NaN;
  }
  return sign * Math.pow(2, exponent - 15) * (1 + (fraction / 1024));
}

export function decodeUnsignedFloat16Bits(bits) {
  const exponent = (bits >> 10) & 0x1F;
  const fraction = bits & 0x03FF;
  if (exponent === 0) {
    if (fraction === 0) return 0;
    return Math.pow(2, -14) * (fraction / 1024);
  }
  if (exponent === 0x1F) {
    if (fraction === 0) return Infinity;
    return Number.NaN;
  }
  return Math.pow(2, exponent - 15) * (1 + (fraction / 1024));
}

export function readBinaryValue(view, offset, type) {
  switch (type) {
    case 'uint8': return view.getUint8(offset);
    case 'int8': return view.getInt8(offset);
    case 'uint16le': return view.getUint16(offset, true);
    case 'uint16be': return view.getUint16(offset, false);
    case 'int16le': return view.getInt16(offset, true);
    case 'int16be': return view.getInt16(offset, false);
    case 'ufloat16le': return decodeUnsignedFloat16Bits(view.getUint16(offset, true));
    case 'ufloat16be': return decodeUnsignedFloat16Bits(view.getUint16(offset, false));
    case 'float16le': return decodeFloat16Bits(view.getUint16(offset, true));
    case 'float16be': return decodeFloat16Bits(view.getUint16(offset, false));
    case 'uint32le': return view.getUint32(offset, true);
    case 'uint32be': return view.getUint32(offset, false);
    case 'int32le': return view.getInt32(offset, true);
    case 'int32be': return view.getInt32(offset, false);
    case 'float32le': return view.getFloat32(offset, true);
    case 'float32be': return view.getFloat32(offset, false);
    default: return view.getUint8(offset);
  }
}

export function computeChecksum8(bytes) {
  return (Array.isArray(bytes) ? bytes : Array.from(bytes || []))
    .reduce((sum, value) => (sum + (Number(value) & 0xFF)) & 0xFF, 0);
}

export function parseBinarySchemaFrameAt(buffer, schema, startIndex = 0) {
  if (!Array.isArray(schema) || !schema.length) return null;
  const bytes = Array.isArray(buffer) ? buffer : Array.from(buffer || []);
  if (startIndex >= bytes.length) {
    return { status: 'incomplete', nextIndex: startIndex };
  }
  const view = new DataView(Uint8Array.from(bytes).buffer);
  const cards = [];
  const values = {};
  const checksumBytes = [];
  let offset = startIndex;
  for (const row of schema) {
    if (row.kind === 'gap') {
      const literal = safeHexBytes(row.value);
      if (!literal.length) {
        if (offset + 1 > bytes.length) {
          return { status: 'incomplete', nextIndex: startIndex };
        }
        offset += 1;
        continue;
      }
      if (offset + literal.length > bytes.length) {
        return { status: 'incomplete', nextIndex: startIndex };
      }
      const ok = literal.every((value, index) => bytes[offset + index] === value);
      if (!ok) {
        return { status: 'mismatch', nextIndex: startIndex + 1 };
      }
      offset += literal.length;
      continue;
    }
    if (row.kind === 'header' || row.kind === 'footer') {
      const literal = safeHexBytes(row.value);
      if (!literal.length) continue;
      if (offset + literal.length > bytes.length) {
        return { status: 'incomplete', nextIndex: startIndex };
      }
      const ok = literal.every((value, index) => bytes[offset + index] === value);
      if (!ok) {
        return { status: 'mismatch', nextIndex: startIndex + 1 };
      }
      offset += literal.length;
      continue;
    }
    if (row.kind === 'checksum') {
      if (offset + 1 > bytes.length) {
        return { status: 'incomplete', nextIndex: startIndex };
      }
      const checksumByte = bytes[offset] & 0xFF;
      const expectedChecksum = computeChecksum8(checksumBytes);
      const checksumName = String(row.name || 'checksum').trim() || 'checksum';
      const checksumOk = checksumByte === expectedChecksum;
      const actualHex = bytesToCompactHex([checksumByte]);
      const expectedHex = bytesToCompactHex([expectedChecksum]);
      cards.push({
        key: checksumName,
        value: checksumByte,
        display: checksumOk ? actualHex : `${actualHex}!=${expectedHex}`,
        status: checksumOk ? 'ok' : 'error',
      });
      values[checksumName] = checksumByte;
      offset += 1;
      continue;
    }
    const meta = getBinaryTypeMeta(row.dataType);
    if (offset + meta.bytes > bytes.length) {
      return { status: 'incomplete', nextIndex: startIndex };
    }
    const baseName = String(row.name || `${row.dataType}${cards.length}`).trim();
    if (row.dataType === 'bool8') {
      const raw = view.getUint8(offset);
      const bitString = raw.toString(2).padStart(8, '0');
      cards.push({ key: baseName, value: bitString, display: bitString });
      values[baseName] = bitString;
      for (let bit = 0; bit < 8; bit += 1) {
        const key = `${baseName}.${bit}`;
        const value = Boolean(raw & (1 << bit));
        values[key] = value ? 1 : 0;
      }
      checksumBytes.push(raw);
      offset += 1;
      continue;
    }
    const value = readBinaryValue(view, offset, row.dataType);
    cards.push({ key: baseName, value });
    values[baseName] = value;
    for (let i = 0; i < meta.bytes; i += 1) {
      checksumBytes.push(bytes[offset + i] & 0xFF);
    }
    offset += meta.bytes;
  }
  return {
    status: 'ok',
    nextIndex: offset,
    frame: {
      cards,
      values,
      bytes: Uint8Array.from(bytes.slice(startIndex, offset)),
    },
  };
}

export function getBinarySyncHeader(schema) {
  const headerRow = (schema || []).find((row) => row.kind === 'header' && safeHexBytes(row.value).length);
  return headerRow ? safeHexBytes(headerRow.value) : [];
}

export function findSubarrayIndex(source, pattern, fromIndex = 0) {
  if (!pattern.length) return fromIndex;
  const maxStart = source.length - pattern.length;
  for (let i = fromIndex; i <= maxStart; i += 1) {
    let matched = true;
    for (let j = 0; j < pattern.length; j += 1) {
      if (source[i + j] !== pattern[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

export function extractBinarySchemaFramesFromBytes(bufferBytes, schema) {
  const bytes = Array.isArray(bufferBytes) ? bufferBytes : Array.from(bufferBytes || []);
  const frames = [];
  const header = getBinarySyncHeader(schema);
  const retainTail = Math.max(32, header.length > 0 ? header.length - 1 : 0);
  let offset = 0;

  while (offset < bytes.length) {
    if (header.length) {
      const headerIndex = findSubarrayIndex(bytes, header, offset);
      if (headerIndex === -1) {
        return { frames, remainder: bytes.slice(Math.max(offset, bytes.length - retainTail)) };
      }
      offset = headerIndex;
    }

    const parsed = parseBinarySchemaFrameAt(bytes, schema, offset);
    if (!parsed || parsed.status === 'incomplete') {
      break;
    }
    if (parsed.status === 'mismatch') {
      offset = Math.max(offset + 1, parsed.nextIndex || (offset + 1));
      continue;
    }
    frames.push(parsed.frame);
    offset = parsed.nextIndex;
  }

  return { frames, remainder: bytes.slice(offset) };
}
