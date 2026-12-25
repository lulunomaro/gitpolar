/**
 * Flicker-free modal controller with Edge double-click pass-through guard
 * (backdropPointerDown + e.detail > 0 + openedAt > 260ms), Escape & focus management,
 * zero inline style attributes, and a safe JSON-based deep clone helper.
 */

import { esc, escAttr } from './escape.js';

/**
 * Deep-clone JSON-compatible data safely without browser clone crashes on Edge 159.
 */
export function cloneData(val, fallback = null) {
  if (val === null || val === undefined) return fallback;
  try {
    return JSON.parse(JSON.stringify(val));
  } catch {
    return fallback;
  }
}

function defaultRaf(fn) {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return globalThis.requestAnimationFrame(fn);
  }
  return globalThis.setTimeout(fn, 0);
}

function queryWithin(root, doc, selector) {
  if (!selector) return null;
  if (root && typeof root.querySelector === 'function') {
    const inside = root.querySelector(selector);
    if (inside) return inside;
  }
  if (doc && typeof doc.querySelector === 'function') {
    return doc.querySelector(selector);
  }
  return null;
}

function focusSafely(el) {
  if (!el || el.isConnected === false || typeof el.focus !== 'function') return false;
  try {
    el.focus({ preventScroll: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Create a configurable modal controller supporting both pre-rendered static modal shells
 * (titleSelector/bodySelector/footerSelector) and dynamic backdrop roots.
 */
export function createModalController({
  overlayEl = null,
  overlaySelector = null,
  titleSelector = null,
  bodySelector = null,
  footerSelector = null,
  closeSelector = '[data-modal-close]',
  openClass = 'is-open',
  guardMs = 260,
  closeDelayMs = 180,
  boxClass = 'gp-modal-box',
  headClass = 'gp-modal-head',
  bodyClass = 'gp-modal-body',
  footClass = 'gp-modal-foot',
  closeBtnClass = 'gp-modal-close',
  closeLabel = '关闭',
  doc = globalThis.document,
  raf = defaultRaf,
  now = () => Date.now(),
  setTimeoutFn = globalThis.setTimeout.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout.bind(globalThis),
} = {}) {
  let sessionToken = 0;
  let closeTimer = null;
  let openState = false;
  let openedAt = 0;
  let backdropPointerDown = false;
  let activeAllowBackdropClose = false;
  let activeAllowEscapeClose = false;
  let activeOnClose = null;
  let activeDynamicMode = false;
  let activeRoot = null;
  let previousFocus = null;
  let detachListeners = null;

  const resolveOverlay = () => {
    if (overlayEl) return overlayEl;
    if (overlaySelector && doc && typeof doc.querySelector === 'function') {
      return doc.querySelector(overlaySelector);
    }
    return null;
  };

  const clearPendingCloseTimer = () => {
    if (closeTimer !== null) {
      clearTimeoutFn(closeTimer);
      closeTimer = null;
    }
  };

  const unbindActiveListeners = () => {
    if (detachListeners) {
      const fn = detachListeners;
      detachListeners = null;
      fn();
    }
  };

  const close = ({ immediate = false, reason = 'programmatic' } = {}) => {
    const root = activeRoot || resolveOverlay();
    const token = ++sessionToken;
    const wasOpen = openState;
    const onCloseCb = activeOnClose;
    const restoreEl = previousFocus;
    const dynamicMode = activeDynamicMode;

    clearPendingCloseTimer();
    unbindActiveListeners();

    openState = false;
    backdropPointerDown = false;
    activeAllowBackdropClose = false;
    activeAllowEscapeClose = false;
    activeOnClose = null;
    previousFocus = null;

    if (root) {
      root.classList?.remove?.(openClass);
      const finalizeHide = () => {
        if (token !== sessionToken) return;
        root.hidden = true;
        if (dynamicMode) {
          root.innerHTML = '';
        }
      };
      if (immediate || closeDelayMs <= 0) {
        finalizeHide();
      } else {
        closeTimer = setTimeoutFn(() => {
          closeTimer = null;
          finalizeHide();
        }, closeDelayMs);
      }
    }

    if (wasOpen && restoreEl) {
      focusSafely(restoreEl);
    }
    if (wasOpen && typeof onCloseCb === 'function') {
      onCloseCb({ reason });
    }
    return wasOpen;
  };

  const open = ({
    title = '',
    bodyHtml = '',
    footerHtml = '',
    onMount = null,
    onClose = null,
    allowBackdropClose = false,
    allowEscapeClose = allowBackdropClose,
    wide = false,
    initialFocusSelector = null,
  } = {}) => {
    const root = resolveOverlay();
    if (!root) return false;

    const wasAlreadyOpen = openState;
    const token = ++sessionToken;
    clearPendingCloseTimer();
    unbindActiveListeners();

    if (!wasAlreadyOpen) {
      previousFocus = doc?.activeElement || null;
    }

    activeRoot = root;
    openState = true;
    openedAt = now();
    backdropPointerDown = false;
    activeAllowBackdropClose = Boolean(allowBackdropClose);
    activeAllowEscapeClose = Boolean(allowEscapeClose);
    activeOnClose = typeof onClose === 'function' ? onClose : null;

    const hasStaticSelectors = Boolean(titleSelector || bodySelector || footerSelector);
    const titleEl = hasStaticSelectors ? queryWithin(root, doc, titleSelector) : null;
    const bodyEl = hasStaticSelectors ? queryWithin(root, doc, bodySelector) : null;
    const footerEl = hasStaticSelectors ? queryWithin(root, doc, footerSelector) : null;

    if (hasStaticSelectors && (titleEl || bodyEl || footerEl)) {
      activeDynamicMode = false;
      if (titleEl) titleEl.textContent = String(title ?? '');
      if (bodyEl) bodyEl.innerHTML = String(bodyHtml ?? '');
      if (footerEl) {
        footerEl.innerHTML = String(footerHtml ?? '');
        footerEl.hidden = !footerHtml;
      }
      const box = root.querySelector?.('[role="dialog"]');
      if (box?.classList) {
        box.classList.toggle('wide', Boolean(wide));
      }
    } else {
      activeDynamicMode = true;
      const boxClasses = `${escAttr(boxClass)}${wide ? ' wide' : ''}`;
      root.innerHTML = `<div class="${boxClasses}" role="dialog" aria-modal="true" tabindex="-1"><div class="${escAttr(headClass)}"><strong>${esc(title)}</strong><button type="button" class="${escAttr(closeBtnClass)}" data-modal-close>${esc(closeLabel)}</button></div><div class="${escAttr(bodyClass)}">${String(bodyHtml ?? '')}</div>${footerHtml ? `<div class="${escAttr(footClass)}">${String(footerHtml)}</div>` : ''}</div>`;
    }

    root.hidden = false;
    root.classList?.remove?.(openClass);
    raf(() => {
      if (token === sessionToken && openState && !root.hidden) {
        root.classList?.add?.(openClass);
      }
    });

    const onPointerDown = (e) => {
      backdropPointerDown = e?.target === root;
    };

    const onClick = (e) => {
      const target = e?.target;
      if (closeSelector && target && typeof target.closest === 'function' && target.closest(closeSelector)) {
        backdropPointerDown = false;
        close({ reason: 'close-button' });
        return;
      }
      const canCloseBackdrop =
        activeAllowBackdropClose &&
        backdropPointerDown &&
        Number(e?.detail) > 0 &&
        target === root &&
        now() - openedAt > guardMs;
      backdropPointerDown = false;
      if (canCloseBackdrop) {
        close({ reason: 'backdrop' });
      }
    };

    const onKeyDown = (e) => {
      if (!openState || root.hidden) return;
      if (e?.key === 'Escape' && activeAllowEscapeClose) {
        e.preventDefault?.();
        close({ reason: 'escape' });
      }
    };

    const directCloseButtons = [];
    const onDirectCloseClick = () => close({ reason: 'close-button' });

    if (typeof root.addEventListener === 'function') {
      root.addEventListener('pointerdown', onPointerDown);
      root.addEventListener('click', onClick);
    } else {
      root.onpointerdown = onPointerDown;
      root.onclick = onClick;
    }

    if (closeSelector) {
      const nodes =
        typeof root.querySelectorAll === 'function'
          ? [...root.querySelectorAll(closeSelector)]
          : typeof root.querySelector === 'function'
            ? [root.querySelector(closeSelector)].filter(Boolean)
            : [];
      for (const btn of nodes) {
        if (typeof btn.addEventListener === 'function') {
          btn.addEventListener('click', onDirectCloseClick);
          directCloseButtons.push(btn);
        }
      }
    }

    doc?.addEventListener?.('keydown', onKeyDown);

    detachListeners = () => {
      if (typeof root.removeEventListener === 'function') {
        root.removeEventListener('pointerdown', onPointerDown);
        root.removeEventListener('click', onClick);
      } else {
        if (root.onpointerdown === onPointerDown) root.onpointerdown = null;
        if (root.onclick === onClick) root.onclick = null;
      }
      for (const btn of directCloseButtons) {
        btn.removeEventListener?.('click', onDirectCloseClick);
      }
      doc?.removeEventListener?.('keydown', onKeyDown);
    };

    onMount?.(root);

    const focusTarget =
      (initialFocusSelector ? root.querySelector?.(initialFocusSelector) : null) ||
      root.querySelector?.('[autofocus]') ||
      root.querySelector?.('[role="dialog"]') ||
      root.querySelector?.(closeSelector);
    focusSafely(focusTarget);

    return true;
  };

  const confirm = ({
    title = '',
    messageHtml = '',
    confirmText = '确认',
    cancelText = '取消',
    confirmClass = '',
    cancelClass = '',
    onConfirm = null,
    onError = null,
  } = {}) => {
    const cancelClasses = escAttr(String(cancelClass || '').trim());
    const confirmClasses = escAttr(String(confirmClass || '').trim());
    return open({
      title,
      bodyHtml: `<div>${String(messageHtml ?? '')}</div>`,
      footerHtml: `<button type="button"${cancelClasses ? ` class="${cancelClasses}"` : ''} data-modal-cancel>${esc(cancelText)}</button><button type="button"${confirmClasses ? ` class="${confirmClasses}"` : ''} data-modal-ok>${esc(confirmText)}</button>`,
      allowBackdropClose: false,
      allowEscapeClose: false,
      onMount(root) {
        root.querySelector?.('[data-modal-cancel]')?.addEventListener?.('click', () => close({ reason: 'cancel' }));
        const okBtn = root.querySelector?.('[data-modal-ok]');
        okBtn?.addEventListener?.('click', async () => {
          okBtn.disabled = true;
          try {
            await onConfirm?.();
            close({ reason: 'confirm' });
          } catch (err) {
            okBtn.disabled = false;
            onError?.(err);
          }
        });
      },
    });
  };

  const dispose = () => {
    close({ immediate: true, reason: 'dispose' });
    activeRoot = null;
  };

  return {
    open,
    close,
    confirm,
    dispose,
    isOpen: () => openState,
  };
}
