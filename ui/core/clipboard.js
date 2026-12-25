/**
 * Unified clipboard writer with secure-context Clipboard API primary path and
 * dialog[open] top-layer aware CSP-safe textarea fallback (uses .gp-clipboard-sink class,
 * zero inline style mutations).
 */

const CLIPBOARD_SINK_CLASS = 'gp-clipboard-sink';
const buttonFeedbackState = new WeakMap();

function execTextareaCopy(str, { host = null, doc = globalThis.document } = {}) {
  if (!doc || typeof doc.createElement !== 'function') return false;
  const prev = doc.activeElement || null;
  const container =
    host ||
    (typeof doc.querySelector === 'function' ? doc.querySelector('dialog[open]') : null) ||
    doc.body ||
    doc.documentElement;
  if (!container || typeof container.appendChild !== 'function') return false;

  const ta = doc.createElement('textarea');
  ta.className = CLIPBOARD_SINK_CLASS;
  ta.value = str;
  if (typeof ta.setAttribute === 'function') {
    ta.setAttribute('readonly', '');
    ta.setAttribute('aria-hidden', 'true');
  }
  ta.tabIndex = -1;
  container.appendChild(ta);

  let copied = false;
  try {
    ta.focus?.({ preventScroll: true });
    ta.select?.();
    ta.setSelectionRange?.(0, ta.value.length);
    copied = Boolean(typeof doc.execCommand === 'function' && doc.execCommand('copy'));
  } catch {
    copied = false;
  } finally {
    if (typeof ta.remove === 'function') {
      ta.remove();
    } else if (typeof container.removeChild === 'function') {
      try {
        container.removeChild(ta);
      } catch {
        // Ignore already-detached sink element.
      }
    }
    if (prev && typeof prev.focus === 'function') {
      try {
        prev.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors on detached previous elements.
      }
    }
  }
  return copied;
}

/**
 * Write text to clipboard, preferring navigator.clipboard.writeText in secure contexts
 * and transparently falling back to an offscreen .gp-clipboard-sink textarea copy.
 */
export async function writeClipboardText(
  text,
  { host = null, win = globalThis.window, doc = globalThis.document, nav = globalThis.navigator } = {},
) {
  const str = String(text ?? '');
  if (win?.isSecureContext && nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
    try {
      await nav.clipboard.writeText(str);
      return true;
    } catch {
      // Fall through to synchronous execCommand fallback.
    }
  }
  return execTextareaCopy(str, { host, doc });
}

function selectFallbackElement(el) {
  if (!el) return;
  try {
    el.focus?.({ preventScroll: true });
    el.select?.();
    if (typeof el.setSelectionRange === 'function' && typeof el.value === 'string') {
      el.setSelectionRange(0, el.value.length);
    }
  } catch {
    // Non-selectable element; ignore gracefully.
  }
}

/**
 * Copy text and apply optional temporary button feedback, failure selection fallback,
 * and result callbacks.
 */
export async function copyWithFeedback(
  text,
  {
    buttonEl = null,
    host = null,
    doneHtml = null,
    doneText = '已复制',
    copiedClass = 'is-copied',
    durationMs = 1600,
    onResult = null,
    onSuccess = null,
    onFailure = null,
    fallbackSelectEl = null,
    win = globalThis.window,
    doc = globalThis.document,
    nav = globalThis.navigator,
  } = {},
) {
  const copied = await writeClipboardText(text, { host, win, doc, nav });

  if (copied && buttonEl) {
    let entry = buttonFeedbackState.get(buttonEl);
    if (!entry) {
      entry = {
        useHtml: doneHtml !== null && doneHtml !== undefined,
        origHtml: buttonEl.innerHTML,
        origText: buttonEl.textContent,
        timer: null,
      };
      buttonFeedbackState.set(buttonEl, entry);
    } else if (entry.timer !== null) {
      globalThis.clearTimeout(entry.timer);
      entry.timer = null;
    }

    if (doneHtml !== null && doneHtml !== undefined) {
      entry.useHtml = true;
      buttonEl.innerHTML = String(doneHtml);
    } else {
      entry.useHtml = false;
      buttonEl.textContent = String(doneText);
    }
    if (copiedClass) {
      buttonEl.classList?.add?.(copiedClass);
    }

    const delay = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 1600;
    entry.timer = globalThis.setTimeout(() => {
      entry.timer = null;
      buttonFeedbackState.delete(buttonEl);
      if (buttonEl.isConnected !== false) {
        if (entry.useHtml) {
          buttonEl.innerHTML = entry.origHtml;
        } else {
          buttonEl.textContent = entry.origText;
        }
        if (copiedClass) {
          buttonEl.classList?.remove?.(copiedClass);
        }
      }
    }, delay);
  } else if (!copied && fallbackSelectEl) {
    selectFallbackElement(fallbackSelectEl);
  }

  onResult?.(copied);
  if (copied) {
    onSuccess?.();
  } else {
    onFailure?.();
  }
  return copied;
}
