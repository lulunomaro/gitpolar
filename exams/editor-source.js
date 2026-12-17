import 'monaco-editor/nls/lang/zh-cn.js';
import { editor, Uri, KeyCode, Range, Selection } from 'monaco-editor/editor/editor.api.js';
import 'monaco-editor/editor/contrib/find/browser/findController.js';
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js';
import 'monaco-editor/editor/contrib/comment/browser/comment.js';
import 'monaco-editor/languages/definitions/cpp/register.js';
import 'monaco-editor/languages/definitions/python/register.js';
import {
  extractDisplayAndRanges,
  normalizeNewlines,
  parseScaffold,
  validateAgainstScaffold,
} from '../backend/exam-scaffold.mjs';

self.MonacoEnvironment = {
  getWorker: () => new Worker('/exams/editor-worker.js', { type: 'module' }),
};

function resolveMonacoLanguage(language) {
  if (language === 'python' || language === 'py') return 'python';
  if (language === 'cpp' || language === 'c++') return 'cpp';
  return 'c';
}

let modelSeq = 0;

function computeLockedSpans(totalLen, slotRanges) {
  const spans = [];
  let cursor = 0;
  for (const slot of slotRanges) {
    if (slot.startOffset > cursor) {
      spans.push({ startOffset: cursor, endOffset: slot.startOffset });
    }
    cursor = slot.endOffset;
  }
  if (cursor < totalLen) {
    spans.push({ startOffset: cursor, endOffset: totalLen });
  }
  return spans;
}

function createFreshModel(text, language) {
  const langId = resolveMonacoLanguage(language);
  const ext = langId === 'python' ? 'py' : 'c';
  const model = editor.createModel(text, langId, Uri.file(`/exam-${++modelSeq}.${ext}`));
  model.setEOL(editor.EndOfLineSequence.LF);
  return model;
}

export function createExamCodeEditor(node, {
  language = 'c',
  value = undefined,
  scaffoldTemplate = '',
  readOnly = false,
  onChange = () => {},
  onRun = () => {},
  onCompile = () => {},
  onLockedEditAttempt = () => {},
} = {}) {
  const theme = () => (document.documentElement.dataset.theme === 'dark' ? 'vs-dark' : 'vs');
  let isReadOnly = Boolean(readOnly);
  let currentLang = language;
  let currentTemplate = typeof scaffoldTemplate === 'string' ? scaffoldTemplate : '';
  let parsed = parseScaffold(currentTemplate);
  let extracted = extractDisplayAndRanges(currentTemplate, value, { allowLegacyFallback: isReadOnly });

  const initialModel = createFreshModel(extracted.text, currentLang);

  let lastValidValue = initialModel.getValue();
  let lastValidRanges = extracted.slotRanges;
  let lastValidSelection = null;
  let isRestoring = false;
  let decorationIds = [];
  let lastWarnAt = 0;

  const view = editor.create(node, {
    model: initialModel,
    automaticLayout: true,
    theme: theme(),
    minimap: { enabled: false },
    glyphMargin: extracted.hasLocks,
    fontSize: 14,
    lineHeight: 22,
    tabSize: 4,
    insertSpaces: true,
    scrollBeyondLastLine: false,
    fixedOverflowWidgets: true,
    readOnly: isReadOnly,
    ariaLabel: '在线代码编辑器',
    padding: { top: 10, bottom: 10 },
    renderWhitespace: 'selection',
    wordWrap: 'off',
  });

  function locksActive() {
    return Boolean(parsed.hasLocks && extracted.matchedScaffold && !isReadOnly);
  }

  function findSlotIndexAtOffset(offset) {
    for (let i = 0; i < lastValidRanges.length; i++) {
      const r = lastValidRanges[i];
      if (offset >= r.startOffset && offset <= r.endOffset) return i;
    }
    return -1;
  }

  function findNearestSlotIndex(offset) {
    if (!lastValidRanges.length) return -1;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < lastValidRanges.length; i++) {
      const r = lastValidRanges[i];
      const dist = offset < r.startOffset
        ? r.startOffset - offset
        : (offset > r.endOffset ? offset - r.endOffset : 0);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function isAtSlotBoundary(curModel, pos) {
    if (!curModel || !pos || !lastValidRanges.length) return false;
    const offset = curModel.getOffsetAt(pos);
    const idx = findSlotIndexAtOffset(offset);
    if (idx === -1) return true;
    const r = lastValidRanges[idx];
    return offset === r.startOffset || offset === r.endOffset;
  }

  function applyDecorations() {
    const curModel = view.getModel();
    if (!curModel || curModel.isDisposed()) return;
    if (!parsed.hasLocks || !extracted.matchedScaffold) {
      decorationIds = curModel.deltaDecorations(decorationIds, []);
      return;
    }

    const totalLen = curModel.getValueLength();
    const lineCount = curModel.getLineCount();
    const editableLines = new Set();
    const decorations = [];

    for (const slot of lastValidRanges) {
      const startPos = curModel.getPositionAt(slot.startOffset);
      const endPos = curModel.getPositionAt(slot.endOffset);
      for (let ln = startPos.lineNumber; ln <= endPos.lineNumber; ln++) {
        editableLines.add(ln);
      }

      if (slot.multiline) {
        decorations.push({
          range: new Range(startPos.lineNumber, 1, endPos.lineNumber, 1),
          options: {
            isWholeLine: true,
            className: 'exam-code-slot-block-line',
            linesDecorationsClassName: 'exam-code-slot-gutter',
          },
        });
      } else if (slot.startOffset === slot.endOffset) {
        decorations.push({
          range: new Range(startPos.lineNumber, startPos.column, startPos.lineNumber, startPos.column),
          options: {
            showIfCollapsed: true,
            stickiness: editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
            before: {
              content: ' 在此填入代码 ',
              inlineClassName: 'exam-code-slot-placeholder',
            },
          },
        });
      } else {
        decorations.push({
          range: new Range(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column),
          options: {
            stickiness: editor.TrackedRangeStickiness.AlwaysGrowsWhenTypingAtEdges,
            inlineClassName: 'exam-code-slot-inline',
          },
        });
      }
    }

    // Mark completely locked lines with muted background + gutter lock bar
    for (let ln = 1; ln <= lineCount; ln++) {
      if (!editableLines.has(ln)) {
        decorations.push({
          range: new Range(ln, 1, ln, 1),
          options: {
            isWholeLine: true,
            className: 'exam-code-locked-line',
            glyphMarginClassName: 'exam-code-lock-glyph',
            glyphMarginHoverMessage: { value: '出题人冻结框架（只读）' },
          },
        });
      }
    }

    // Mark partial locked prefixes/suffixes on lines that also contain inline editable slots
    const lockedSpans = computeLockedSpans(totalLen, lastValidRanges);
    for (const span of lockedSpans) {
      const startPos = curModel.getPositionAt(span.startOffset);
      const endPos = curModel.getPositionAt(span.endOffset);
      for (let ln = startPos.lineNumber; ln <= endPos.lineNumber; ln++) {
        if (!editableLines.has(ln)) continue;
        const c1 = ln === startPos.lineNumber ? startPos.column : 1;
        const c2 = ln === endPos.lineNumber ? endPos.column : curModel.getLineMaxColumn(ln);
        if (c2 > c1) {
          decorations.push({
            range: new Range(ln, c1, ln, c2),
            options: {
              inlineClassName: 'exam-code-locked-inline',
              hoverMessage: { value: '冻结框架代码（不可修改）' },
            },
          });
        }
      }
    }

    decorationIds = curModel.deltaDecorations(decorationIds, decorations);
  }

  function focusSlotByIndex(idx, selectContents = false) {
    const curModel = view.getModel();
    if (!curModel || !lastValidRanges.length) return;
    const clamped = ((idx % lastValidRanges.length) + lastValidRanges.length) % lastValidRanges.length;
    const slot = lastValidRanges[clamped];
    const startPos = curModel.getPositionAt(slot.startOffset);
    const endPos = curModel.getPositionAt(slot.endOffset);
    if (selectContents && slot.endOffset > slot.startOffset) {
      view.setSelection(new Selection(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column));
    } else {
      view.setPosition(endPos);
    }
    view.revealPositionInCenterIfOutsideViewport(startPos);
    view.focus();
  }

  applyDecorations();
  lastValidSelection = view.getSelection();

  const selSub = view.onDidChangeCursorSelection((e) => {
    const curModel = view.getModel();
    if (!isRestoring && curModel && curModel.getValue() === lastValidValue) {
      lastValidSelection = e.selection;
      // Isolate undo groups at slot boundaries so a subsequent locked-boundary Backspace/Delete
      // never coalesces with prior valid edits inside the slot.
      if (locksActive() && isAtSlotBoundary(curModel, e.selection.getPosition())) {
        curModel.pushStackElement();
      }
    }
  });

  const changeSub = view.onDidChangeModelContent(() => {
    if (isRestoring) return;
    const curModel = view.getModel();
    if (!curModel) return;
    const nextText = curModel.getValue();

    if (!parsed.hasLocks || !extracted.matchedScaffold) {
      lastValidValue = nextText;
      onChange(nextText);
      return;
    }

    const check = validateAgainstScaffold(parsed, nextText);
    if (check.valid) {
      lastValidValue = check.text;
      lastValidRanges = check.slotRanges;
      const pos = view.getPosition();
      if (pos && isAtSlotBoundary(curModel, pos)) {
        curModel.pushStackElement();
      }
      applyDecorations();
      onChange(lastValidValue);
      return;
    }

    // Disallowed edit outside editable slot: restore immediately on microtask while preserving undo history
    isRestoring = true;
    queueMicrotask(() => {
      try {
        const m = view.getModel();
        if (!m || m.isDisposed()) return;
        view.trigger('scaffold-guard', 'undo', null);
        if (m.getValue() !== lastValidValue) {
          m.pushEditOperations(
            lastValidSelection ? [lastValidSelection] : [],
            [{ range: m.getFullModelRange(), text: lastValidValue }],
            () => (lastValidSelection ? [lastValidSelection] : null),
          );
          m.pushStackElement();
        }
        // If user tried typing on a line that has an inline blank, helpfully jump into that blank
        let jumped = false;
        if (lastValidSelection && lastValidRanges.length) {
          const offset = m.getOffsetAt(lastValidSelection.getPosition());
          if (findSlotIndexAtOffset(offset) === -1) {
            const lineNum = lastValidSelection.positionLineNumber;
            const sameLineIdx = lastValidRanges.findIndex((r) => m.getPositionAt(r.startOffset).lineNumber === lineNum);
            if (sameLineIdx !== -1) {
              focusSlotByIndex(sameLineIdx, false);
              jumped = true;
            }
          }
        }
        if (!jumped && lastValidSelection) {
          view.setSelection(lastValidSelection);
        }
        applyDecorations();
      } finally {
        isRestoring = false;
      }
      const nowMs = Date.now();
      if (nowMs - lastWarnAt > 1800) {
        lastWarnAt = nowMs;
        onLockedEditAttempt(check.error);
      }
    });
  });

  // Use disposable per-instance onKeyDown instead of shared global addCommand (prevents keybinding leaks)
  const keySub = view.onKeyDown((e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.shiftKey && !e.altKey && e.keyCode === KeyCode.Enter) {
      e.preventDefault();
      e.stopPropagation();
      onRun();
      return;
    }
    if (mod && e.shiftKey && !e.altKey && e.keyCode === KeyCode.KeyB) {
      e.preventDefault();
      e.stopPropagation();
      onCompile();
      return;
    }
    if (!locksActive() || !lastValidRanges.length) return;

    // Ctrl+A -> select only current/nearest editable slot
    if (mod && !e.shiftKey && !e.altKey && e.keyCode === KeyCode.KeyA) {
      const curModel = view.getModel();
      if (!curModel) return;
      e.preventDefault();
      e.stopPropagation();
      const pos = view.getPosition();
      const offset = pos ? curModel.getOffsetAt(pos) : 0;
      const idx = findSlotIndexAtOffset(offset);
      focusSlotByIndex(idx !== -1 ? idx : findNearestSlotIndex(offset), true);
      return;
    }

    // Tab / Shift+Tab inside single-line inline blanks -> jump between blanks
    if (!mod && !e.altKey && e.keyCode === KeyCode.Tab) {
      const curModel = view.getModel();
      const pos = view.getPosition();
      if (!curModel || !pos) return;
      const offset = curModel.getOffsetAt(pos);
      const idx = findSlotIndexAtOffset(offset);
      if (idx !== -1 && !lastValidRanges[idx].multiline) {
        e.preventDefault();
        e.stopPropagation();
        focusSlotByIndex(e.shiftKey ? idx - 1 : idx + 1, true);
      }
    }
  });

  const onAppearance = () => editor.setTheme(theme());
  addEventListener('gitpolar:appearance', onAppearance);

  return {
    getValue() {
      return view.getModel()?.getValue() ?? '';
    },
    setValue(nextText) {
      const curModel = view.getModel();
      if (!curModel) return;
      const text = normalizeNewlines(nextText ?? '');
      if (parsed.hasLocks && extracted.matchedScaffold) {
        const check = validateAgainstScaffold(parsed, text);
        if (check.valid) {
          lastValidValue = check.text;
          lastValidRanges = check.slotRanges;
        }
      } else {
        lastValidValue = text;
      }
      if (curModel.getValue() === lastValidValue) return;
      isRestoring = true;
      try {
        curModel.setValue(lastValidValue);
        applyDecorations();
      } finally {
        isRestoring = false;
      }
    },
    setScaffold(nextTemplate, nextValue, nextLanguage) {
      const oldModel = view.getModel();
      if (nextLanguage) currentLang = nextLanguage;
      currentTemplate = typeof nextTemplate === 'string' ? nextTemplate : '';
      parsed = parseScaffold(currentTemplate);
      extracted = extractDisplayAndRanges(currentTemplate, nextValue, { allowLegacyFallback: isReadOnly });
      lastValidValue = extracted.text;
      lastValidRanges = extracted.slotRanges;
      decorationIds = [];
      // Always swap to a fresh model so switching languages or resetting never leaks Undo history
      const freshModel = createFreshModel(lastValidValue, currentLang);
      isRestoring = true;
      try {
        view.setModel(freshModel);
        oldModel?.dispose();
        view.updateOptions({ glyphMargin: extracted.hasLocks });
        applyDecorations();
        lastValidSelection = view.getSelection();
      } finally {
        isRestoring = false;
      }
    },
    setLanguage(nextLanguage) {
      currentLang = nextLanguage;
      const curModel = view.getModel();
      if (!curModel) return;
      editor.setModelLanguage(curModel, resolveMonacoLanguage(nextLanguage));
    },
    setReadOnly(flag) {
      isReadOnly = Boolean(flag);
      view.updateOptions({ readOnly: isReadOnly });
    },
    focusFirstSlot() {
      if (parsed.hasLocks && lastValidRanges.length) {
        focusSlotByIndex(0, false);
      } else {
        view.focus();
      }
    },
    getScaffoldInfo() {
      return {
        hasLocks: parsed.hasLocks && extracted.matchedScaffold,
        slotCount: lastValidRanges.length,
      };
    },
    layout() {
      view.layout();
    },
    focus() {
      view.focus();
    },
    dispose() {
      removeEventListener('gitpolar:appearance', onAppearance);
      keySub.dispose();
      selSub.dispose();
      changeSub.dispose();
      const curModel = view.getModel();
      view.setModel(null);
      curModel?.dispose();
      view.dispose();
    },
  };
}
