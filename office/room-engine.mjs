import * as Y from 'yjs';
import { blankDocumentBytes } from '@docx-editor.dev/core';
import { seedRoom, readRoom } from '@arbidocs/coedit/server';

export { blankDocumentBytes, mergeUpdates, decodeUpdate };
function mergeUpdates(parts) {
  return parts.length === 1 ? parts[0] : Y.mergeUpdates(parts);
}
function decodeUpdate(bytes) {
  return Y.decodeUpdate(bytes);
}
export function seed(bytes) {
  const doc = new Y.Doc();
  try {
    seedRoom(doc, bytes);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}
export function exportDocx(state) {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return readRoom(doc);
  } finally {
    doc.destroy();
  }
}
