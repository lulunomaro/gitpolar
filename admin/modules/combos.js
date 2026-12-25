import { esc } from '../../ui/core/escape.js';

export function renderAdminCombo({
  id = '',
  listId,
  name = 'member',
  values = [],
  placeholder = '选择成员',
  required = true,
  inDialog = false,
}) {
  const opts = values
    .map(
      (v, i) =>
        `<div id="${esc(listId)}-opt-${i}" class="admin-combo-option" role="option" aria-selected="false" data-admin-combo-option="${esc(v)}">${esc(v)}</div>`,
    )
    .join('');
  return (
    `<div class="admin-combo${inDialog ? ' in-dialog' : ''}" data-admin-combo>` +
    `<input ${id ? `id="${esc(id)}" ` : ''}name="${esc(name)}" type="text" autocomplete="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${esc(listId)}" placeholder="${esc(placeholder)}"${required ? ' required' : ''} data-admin-combo-input>` +
    `<span class="admin-combo-arrow" data-admin-combo-arrow aria-hidden="true"></span>` +
    `<div id="${esc(listId)}" class="admin-combo-list${inDialog ? ' in-dialog' : ''}" role="listbox" data-admin-combo-list hidden>${opts}</div>` +
    `</div>`
  );
}

const installedRoots = new WeakSet();

export function installAdminCombos(root = globalThis.document) {
  if (!root || typeof root.addEventListener !== 'function' || installedRoots.has(root)) return;
  installedRoots.add(root);
  let openCombo = null;
  let activeIndex = -1;
  let interactingCombo = null;
  const deferFrame =
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => Promise.resolve().then(fn);

  const getParts = (combo) => {
    if (!combo?.isConnected) return null;
    const input = combo.querySelector('[data-admin-combo-input]');
    const list = combo.querySelector('[data-admin-combo-list]');
    return input && list ? { input, list } : null;
  };
  const visibleOptions = (list) => [...list.querySelectorAll('[data-admin-combo-option]')].filter((el) => !el.hidden);

  function closeCombo(combo = openCombo) {
    if (!combo) return;
    const parts = getParts(combo);
    if (parts) {
      parts.list.hidden = true;
      for (const opt of parts.list.querySelectorAll('[data-admin-combo-option]')) {
        opt.hidden = false;
        opt.setAttribute('aria-selected', 'false');
      }
      parts.input.setAttribute('aria-expanded', 'false');
      parts.input.removeAttribute('aria-activedescendant');
    }
    combo.classList.remove('is-open');
    if (openCombo === combo) {
      openCombo = null;
      activeIndex = -1;
    }
  }

  function setActive(combo, nextIdx, scroll = false) {
    const parts = getParts(combo);
    if (!parts) return;
    const opts = visibleOptions(parts.list);
    for (const opt of parts.list.querySelectorAll('[data-admin-combo-option]')) {
      opt.setAttribute('aria-selected', 'false');
    }
    if (nextIdx < 0 || nextIdx >= opts.length) {
      activeIndex = -1;
      parts.input.removeAttribute('aria-activedescendant');
      return;
    }
    activeIndex = nextIdx;
    const target = opts[nextIdx];
    target.setAttribute('aria-selected', 'true');
    if (target.id) parts.input.setAttribute('aria-activedescendant', target.id);
    if (scroll) target.scrollIntoView?.({ block: 'nearest' });
  }

  function openComboMenu(combo, { filterByInput = false } = {}) {
    const parts = getParts(combo);
    if (!parts || parts.input.disabled || parts.input.readOnly) return;
    if (openCombo && openCombo !== combo) closeCombo(openCombo);
    const raw = parts.input.value.trim();
    const q = filterByInput ? raw.toLocaleLowerCase() : '';
    let visibleCount = 0;
    for (const opt of parts.list.querySelectorAll('[data-admin-combo-option]')) {
      const val = opt.dataset.adminComboOption || '';
      const match = !q || val.toLocaleLowerCase().includes(q);
      opt.hidden = !match;
      opt.setAttribute('aria-selected', 'false');
      if (match) visibleCount++;
    }
    if (!visibleCount) {
      parts.list.hidden = true;
      combo.classList.remove('is-open');
      parts.input.setAttribute('aria-expanded', 'false');
      parts.input.removeAttribute('aria-activedescendant');
      if (openCombo === combo) openCombo = null;
      activeIndex = -1;
      return;
    }
    openCombo = combo;
    activeIndex = -1;
    parts.input.removeAttribute('aria-activedescendant');
    parts.list.hidden = false;
    combo.classList.add('is-open');
    parts.input.setAttribute('aria-expanded', 'true');
  }

  function chooseOption(combo, value) {
    const parts = getParts(combo);
    if (!parts) return;
    const changed = parts.input.value !== value;
    parts.input.value = value;
    closeCombo(combo);
    parts.input.focus({ preventScroll: true });
    if (changed) {
      parts.input.dispatchEvent(new Event('input', { bubbles: true }));
      parts.input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  root.addEventListener(
    'pointerdown',
    (event) => {
      const inCombo = event.target?.closest?.('[data-admin-combo]');
      if (openCombo && (!openCombo.isConnected || inCombo !== openCombo)) closeCombo(openCombo);
      interactingCombo = event.target?.closest?.('[data-admin-combo-list], [data-admin-combo-arrow]')
        ? inCombo
        : null;
    },
    true,
  );
  const clearInteracting = () => {
    interactingCombo = null;
  };
  root.addEventListener('pointerup', clearInteracting, true);
  root.addEventListener('pointercancel', clearInteracting, true);

  root.addEventListener(
    'mousedown',
    (event) => {
      if (event.target?.closest?.('[data-admin-combo-option], [data-admin-combo-arrow]')) event.preventDefault();
    },
    true,
  );

  root.addEventListener('focusin', (event) => {
    const combo = event.target?.closest?.('[data-admin-combo]');
    if (openCombo && combo !== openCombo) closeCombo(openCombo);
    if (event.target?.matches?.('[data-admin-combo-input]') && combo) {
      openComboMenu(combo, { filterByInput: false });
    }
  });

  root.addEventListener('focusout', (event) => {
    if (!event.target?.matches?.('[data-admin-combo-input]')) return;
    const combo = event.target.closest('[data-admin-combo]');
    if (!combo) return;
    deferFrame(() => {
      if (openCombo !== combo || interactingCombo === combo) return;
      if (!combo.isConnected || !combo.contains(root.activeElement)) closeCombo(combo);
    });
  });

  root.addEventListener(
    'click',
    (event) => {
      const opt = event.target?.closest?.('[data-admin-combo-option]');
      if (opt) {
        event.preventDefault();
        event.stopPropagation();
        const combo = opt.closest('[data-admin-combo]');
        if (combo) chooseOption(combo, opt.dataset.adminComboOption || '');
        return;
      }
      const arrow = event.target?.closest?.('[data-admin-combo-arrow]');
      if (arrow) {
        event.preventDefault();
        event.stopPropagation();
        const combo = arrow.closest('[data-admin-combo]');
        const parts = getParts(combo);
        if (!parts || parts.input.disabled || parts.input.readOnly) return;
        if (!parts.list.hidden) closeCombo(combo);
        else {
          parts.input.focus({ preventScroll: true });
          openComboMenu(combo, { filterByInput: false });
        }
        return;
      }
      const input = event.target?.closest?.('[data-admin-combo-input]');
      if (input) {
        const combo = input.closest('[data-admin-combo]');
        const parts = getParts(combo);
        if (parts?.list.hidden) openComboMenu(combo, { filterByInput: false });
      }
    },
    true,
  );

  root.addEventListener('input', (event) => {
    if (!event.target?.matches?.('[data-admin-combo-input]')) return;
    const combo = event.target.closest('[data-admin-combo]');
    if (combo) openComboMenu(combo, { filterByInput: true });
  });

  root.addEventListener(
    'keydown',
    (event) => {
      if (!event.target?.matches?.('[data-admin-combo-input]')) return;
      if (event.isComposing || event.keyCode === 229) return;
      const combo = event.target.closest('[data-admin-combo]');
      const parts = getParts(combo);
      if (!parts) return;
      if (event.key === 'Escape' && !parts.list.hidden) {
        event.preventDefault();
        event.stopPropagation();
        closeCombo(combo);
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (parts.list.hidden) openComboMenu(combo, { filterByInput: false });
        const opts = visibleOptions(parts.list);
        if (!opts.length) return;
        const nextIdx =
          activeIndex < 0
            ? event.key === 'ArrowDown'
              ? 0
              : opts.length - 1
            : event.key === 'ArrowDown'
              ? (activeIndex + 1) % opts.length
              : (activeIndex - 1 + opts.length) % opts.length;
        setActive(combo, nextIdx, true);
        return;
      }
      if (event.key === 'Enter' && !parts.list.hidden && activeIndex >= 0) {
        const opts = visibleOptions(parts.list);
        if (opts[activeIndex]) {
          event.preventDefault();
          chooseOption(combo, opts[activeIndex].dataset.adminComboOption || '');
        }
      }
    },
    true,
  );
}
