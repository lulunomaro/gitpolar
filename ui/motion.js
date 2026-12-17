// AndroidLiquidGlass-inspired press feedback, moving selection markers, and cross-document page transitions for the GitHub preset.
import {
  clearNavTransition,
  consumeNavTransition,
  isExcludedTransitionUrl,
  workspaceDirection,
  workspaceHrefForUrl,
  writeNavTransition,
} from './navigation.js';

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const strips = [
  ['.gp-workspace-tabs', 'indicator'],
  ['#top-nav', 'after'],
  ['.gp-album-tabs', 'after'],
  ['.gh-profile-tabs-inner', 'after'],
  ['.gh-home-tabs', 'border'],
  ['.masthead #tabs', 'after'],
  ['.co-tabs', 'border'],
  ['.branch-picker-tabs', 'border'],
  ['.compare-nav-tabs', 'border'],
  ['#views', 'before'],
  ['#section-nav', 'before'],
  ['.gh-settings-layout > aside nav', 'before'],
  ['.gh-issue-sidebar nav', 'before'],
  ['.gp-guide-index nav', 'before'],
  ['.nt-mode-tabs', 'border'],
  ['.nt-cat-nav', 'before'],
  ['.nt-rail-list', 'before'],
  ['.exam-nav-tabs', 'border'],
  ['.hw-nav-tabs', 'border'],
  ['.di-nav-tabs', 'border'],
  ['.fw-tabs', 'border'],
  ['.tool-tabs', 'border'],
  ['.category-list', 'before'],
  ['.issue-nav-list', 'before'],
  ['.di-nav-list', 'before'],
  ['.task-nav-list', 'before'],
];
const stripSelector = strips.map(([selector]) => selector).join(',');
const activeSelector = '[aria-current="page"], [aria-current="true"], [aria-selected="true"], button[aria-pressed="true"]';
const pressSelector = 'button, a.button, a.btn, a.secondary, a.card, a.metric, a.issue-btn, a.task-btn, a.exam-btn, a.hw-btn, a.di-btn, a.nt-btn, a.gp-icon-button, label.hw-btn, label.di-btn, label.task-btn, summary.button, .gp-menu > summary';
const pressExclude = '#ai-modes, .branch-picker-tabs, .duty-chip-remove, .duty-chip-add, .pc-override-chip-x, .task-title-btn, .task-gantt-title-btn, .item-link, .text-btn, .gh-link, .nt-cat-item, .nt-conv-item, .di-nav-item, .di-link-btn, .gp-drawer nav button';
const pressProperties = ['--gp-scale-x', '--gp-scale-y', '--gp-drag-x', '--gp-drag-y'];
const mainContentSelector = '#view, #issue-app, #task-app, #exam-app, #homework-app, #dev-issue-app, #notify-app, #fw-main, #serialweb-root, #directory, body[data-ui-page="admin"] #workspace, body[data-ui-page="albums"] .shell, main#main, main';

function installPress(signal) {
  let held = null, moveFrame = 0;
  const releases = new Map();
  const on = (type, listener) => window.addEventListener(type, listener, {capture: true, passive: true, signal});

  function clear(state) {
    const {element, light} = state;
    clearTimeout(releases.get(state));
    releases.delete(state);
    element.removeAttribute('data-gp-press');
    element.removeAttribute('data-gp-relative');
    for (const property of pressProperties) element.style.removeProperty(property);
    light.remove();
  }
  function release(immediate = false) {
    if (!held) return;
    const state = held;
    held = null;
    cancelAnimationFrame(moveFrame);
    moveFrame = 0;
    if (immediate || !state.element.isConnected) return clear(state);
    state.element.dataset.gpPress = 'return';
    releases.set(state, setTimeout(() => clear(state), 240));
  }
  function position({element, light, rect, startX, startY}, x, y) {
    light.style.setProperty('--gp-light-x', `${Math.max(0, Math.min(rect.width, x - rect.left))}px`);
    light.style.setProperty('--gp-light-y', `${Math.max(0, Math.min(rect.height, y - rect.top))}px`);
    element.style.setProperty('--gp-drag-x', `${2 * Math.tanh((x - startX) / 16)}px`);
    element.style.setProperty('--gp-drag-y', `${1.5 * Math.tanh((y - startY) / 16)}px`);
  }
  function begin(event, keyboard = false) {
    const element = event.target.closest?.(pressSelector);
    if (!element || element.matches(':disabled, [aria-disabled="true"]') || element.closest(pressExclude)) return;
    release(true);
    for (const state of releases.keys()) if (state.element === element) clear(state);
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const startX = keyboard ? rect.left + rect.width / 2 : event.clientX;
    const startY = keyboard ? rect.top + rect.height / 2 : event.clientY;
    const light = document.createElement('span');
    light.className = 'gp-press-light';
    light.style.setProperty('--gp-light-size', `${Math.max(48, Math.min(240, Math.max(rect.width, rect.height) * 1.7))}px`);
    light.setAttribute('aria-hidden', 'true');
    held = {element, rect, light, startX, startY, pointerId: keyboard ? null : event.pointerId};
    if (getComputedStyle(element).position === 'static') element.dataset.gpRelative = '';
    element.style.setProperty('--gp-scale-x', 1 + Math.min(.028, 1.8 / rect.width));
    element.style.setProperty('--gp-scale-y', 1 + Math.min(.042, 1.5 / rect.height));
    position(held, startX, startY);
    element.dataset.gpPress = 'held';
    element.append(light);
  }
  on('pointermove', event => {
    if (held?.pointerId !== event.pointerId) return;
    if (event.pointerType === 'touch' && Math.hypot(event.clientX - held.startX, event.clientY - held.startY) > 8) release(true);
    else {
      held.x = event.clientX;
      held.y = event.clientY;
      if (!moveFrame) moveFrame = requestAnimationFrame(() => {
        moveFrame = 0;
        if (held) position(held, held.x, held.y);
      });
    }
  });
  on('pointerup', event => { if (held?.pointerId === event.pointerId) release(); });
  on('pointercancel', event => { if (held?.pointerId === event.pointerId) release(true); });
  on('keyup', event => { if (held?.pointerId === null && ['Enter', ' '].includes(event.key)) release(); });
  on('blur', event => { if (event.target === window || event.target === held?.element) release(true); });
  signal.addEventListener('abort', () => {
    release(true);
    for (const state of releases.keys()) clear(state);
  });
  return begin;
}

function markerGeometry(item, kind) {
  const rect = item.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  if (kind === 'indicator') {
    const indicator = item.querySelector(':scope > .gp-tab-indicator');
    if (indicator) {
      const ir = indicator.getBoundingClientRect();
      if (ir.width && ir.height) {
        return { x: ir.left, y: ir.top, width: ir.width, height: ir.height, color: getComputedStyle(indicator).backgroundColor };
      }
    }
    return markerGeometry(item, 'after');
  }
  if (kind === 'border') {
    const style = getComputedStyle(item);
    const height = parseFloat(style.borderBottomWidth);
    if (!height) return null;
    let color = style.borderBottomColor;
    if (!color || color === 'transparent' || color === 'rgba(0, 0, 0, 0)') {
      color = getComputedStyle(document.documentElement).getPropertyValue('--orange').trim() || '#fd8c73';
    }
    return {x: rect.left, y: rect.bottom - height, width: rect.width, height, color};
  }
  const style = getComputedStyle(item, `::${kind}`);
  if (style.display === 'none' || style.content === 'none') return null;
  const width = parseFloat(style.width), height = parseFloat(style.height);
  if (!width || !height) return null;
  const x = rect.left + item.clientLeft + (parseFloat(style.left) || 0);
  const y = rect.top + item.clientTop + (kind === 'before' ? parseFloat(style.top) || 0 : item.clientHeight - (parseFloat(style.bottom) || 0) - height);
  return {x, y, width, height, color: style.backgroundColor};
}

function installNavigation(signal) {
  const previous = new Map();
  const key = item => item.getAttribute('href') || item.dataset.kind || item.dataset.tab || item.dataset.group || item.dataset.section || item.dataset.view || item.dataset.mode || item.dataset.topic || item.dataset.filter || item.id;
  let flight, frame = 0, arrival;

  function clearArrival() {
    arrival?.cancel();
    arrival = null;
    delete document.documentElement.dataset.gpFallbackEnter;
  }
  function animateContentEnter(target, direction) {
    if (!target || target.matches('.is-enter-right, .is-enter-left, .is-enter-fade')) return;
    clearArrival();
    const keyframes =
      direction === 'forward'
        ? [{ opacity: 0.01, transform: 'translateX(14px)' }, { opacity: 1, transform: 'none' }]
        : direction === 'back'
          ? [{ opacity: 0.01, transform: 'translateX(-14px)' }, { opacity: 1, transform: 'none' }]
          : [{ opacity: 0.01 }, { opacity: 1 }];
    const duration = direction === 'fade' ? 170 : 200;
    const easing = direction === 'fade' ? 'ease-out' : 'cubic-bezier(.22, 1, .36, 1)';
    let anim;
    try {
      anim = target.animate(keyframes, { duration, easing });
    } catch {
      return;
    }
    if (direction !== 'fade') document.documentElement.dataset.gpFallbackEnter = '';
    arrival = anim;
    const done = () => {
      if (arrival === anim) {
        arrival = null;
        delete document.documentElement.dataset.gpFallbackEnter;
      }
    };
    anim.onfinish = done;
    anim.oncancel = done;
  }
  function stop() {
    if (!flight) return;
    flight.item.removeAttribute('data-gp-line');
    flight.strip.removeAttribute('data-gp-track');
    flight.animation.cancel();
    flight.line.remove();
    flight = null;
  }
  function mount(line, strip, item, kind, end) {
    // Keep the marker inside the real scroller or disclosure so it clips and closes with it.
    if (getComputedStyle(strip).position === 'static') strip.dataset.gpTrack = '';
    const bounds = strip.getBoundingClientRect();
    Object.assign(line.style, {
      left: `${end.x - bounds.left - strip.clientLeft + strip.scrollLeft}px`,
      top: `${end.y - bounds.top - strip.clientTop + strip.scrollTop}px`,
      width: `${end.width}px`, height: `${end.height}px`, backgroundColor: end.color,
    });
    if (line.parentElement !== strip) strip.append(line);
    item.dataset.gpLine = kind;
  }
  function move(selector, strip, item, kind, start, end) {
    stop();
    if (!end || !(end.width > 0.5) || !(end.height > 0.5)) return;
    const line = document.createElement('span');
    line.className = 'gp-travel-line';
    line.setAttribute('aria-hidden', 'true');
    mount(line, strip, item, kind, end);
    const vertical = kind === 'before';
    const dx = start.x - end.x, dy = start.y - end.y;
    const distance = Math.abs(vertical ? dy : dx);
    if (!Number.isFinite(distance)) { line.remove(); item.removeAttribute('data-gp-line'); strip.removeAttribute('data-gp-track'); return; }
    const reach = Math.min(14, distance * .12);
    // The leading edge stretches into the movement and relaxes as the tab arrives.
    const frames = Array.from({length: 11}, (_, index) => {
      const t = index / 10;
      const remaining = (1 - t) ** 3;
      const stretch = reach * 9.48 * t * remaining;
      const x = dx * remaining - (!vertical && dx > 0 ? stretch : 0);
      const y = dy * remaining - (vertical && dy > 0 ? stretch : 0);
      const sx = Math.max(0.05, 1 + ((start.width - end.width) * remaining + (vertical ? 0 : stretch)) / end.width);
      const sy = Math.max(0.05, 1 + ((start.height - end.height) * remaining + (vertical ? stretch : 0)) / end.height);
      return {transform: `translate(${x}px, ${y}px) scale(${sx}, ${sy})`};
    });
    let animation;
    try {
      animation = line.animate(frames, {duration: 155 + Math.min(85, distance * .23)});
    } catch {
      line.remove();
      item.removeAttribute('data-gp-line');
      strip.removeAttribute('data-gp-track');
      return;
    }
    flight = {selector, strip, item, line, animation, lastRect: start};
    animation.onfinish = () => { if (flight?.animation === animation) stop(); };
  }
  function relayCrossPage(handoff) {
    if (!handoff) return;
    const direction = handoff.fromUrl ? workspaceDirection(handoff.fromUrl, location.href) : (handoff.direction || 'fade');
    const strip = document.querySelector('.gp-workspace-tabs');
    const item = strip?.querySelector(activeSelector);
    if (strip && !strip.closest('[hidden], details:not([open])') && item) {
      const id = key(item);
      if (id) previous.set('.gp-workspace-tabs', id);
      const end = markerGeometry(item, 'indicator');
      const m = handoff.marker;
      if (end && m && Number.isFinite(m.x) && Number.isFinite(m.width) && m.width > 0) {
        const bounds = strip.getBoundingClientRect();
        if (Math.abs(m.x - end.x) > 1 || Math.abs(m.width - end.width) > 1) {
          const clampedX = Math.max(bounds.left - 8, Math.min(bounds.right + 8, m.x));
          move('.gp-workspace-tabs', strip, item, 'indicator', {
            x: clampedX,
            y: end.y,
            width: Math.max(1, m.width),
            height: end.height,
            color: m.color || end.color,
          }, end);
        }
      }
    }
    const target = document.querySelector(mainContentSelector);
    if (target) animateContentEnter(target, direction);
  }
  function sync() {
    frame = 0;
    for (const [selector, kind] of strips) {
      const strip = document.querySelector(selector);
      const item = strip?.querySelector(activeSelector);
      if (!item || strip.closest('[hidden], details:not([open])')) {
        previous.delete(selector);
        if (flight?.selector === selector) stop();
        continue;
      }
      const id = key(item), old = previous.get(selector);
      previous.set(selector, id);
      if (!old || !id) continue;
      if (old === id) {
        // A server reply can replace the links while their selection is still travelling.
        if (flight?.selector === selector && flight.item !== item) {
          const end = markerGeometry(item, kind);
          if (!end) { stop(); continue; }
          flight.strip.removeAttribute('data-gp-track');
          flight.item.removeAttribute('data-gp-line');
          mount(flight.line, strip, item, kind, end);
          Object.assign(flight, {strip, item});
        }
        continue;
      }
      const before = [...strip.querySelectorAll('a, button')].find(link => key(link) === old);
      const end = markerGeometry(item, kind);
      if (!before || !end) continue;
      const a = before.getBoundingClientRect(), b = item.getBoundingClientRect();
      let start = {
        x: end.x + a.x - b.x, y: end.y + a.y - b.y,
        width: kind === 'before' ? end.width : Math.max(1, end.width + a.width - b.width),
        height: kind === 'before' ? Math.max(1, end.height + a.height - b.height) : end.height,
      };
      if (flight?.selector === selector) start = flight.line.isConnected ? flight.line.getBoundingClientRect() : flight.lastRect;
      move(selector, strip, item, kind, start, end);
    }
  }
  function queue() { if (!frame) frame = requestAnimationFrame(sync); }
  const hosts = `${stripSelector}, #view, #page, #notify-app, .nt-layout, #exam-app, #homework-app, #dev-issue-app, #issue-app, #task-app, #fw-main, #serialweb-root, #gp-guide, #main`;
  const observer = new MutationObserver(records => {
    if (records.some(({target, type}) => target instanceof Element &&
      (type === 'childList' ? target.matches(hosts) : target.closest(stripSelector)))) queue();
  });
  observer.observe(document.body, {subtree: true, childList: true, attributes: true, attributeFilter: ['aria-current', 'aria-selected', 'aria-pressed']});
  document.addEventListener('toggle', event => { if (event.target.matches('.branch-picker')) queue(); }, {capture: true, signal});
  function rememberPosition() {
    const rect = flight?.line.getBoundingClientRect();
    if (rect?.width && rect.height) flight.lastRect = rect;
  }
  // A click or history traversal can replace every tab before the next paint.
  addEventListener('click', rememberPosition, {capture: true, passive: true, signal});
  addEventListener('hashchange', event => {
    rememberPosition();
    queue();
    const route = url => new URL(url).hash.split('?')[0];
    if (route(event.oldURL) === route(event.newURL)) return;
    const oldWs = workspaceHrefForUrl(event.oldURL);
    const newWs = workspaceHrefForUrl(event.newURL);
    if (oldWs && newWs && oldWs !== newWs) {
      const rootView = document.querySelector('#view');
      if (rootView) {
        animateContentEnter(rootView, workspaceDirection(event.oldURL, event.newURL));
        return;
      }
    }
    const target = document.querySelector('#view, #page, #heading, #issue-app, #dev-issue-stage, #dev-issue-app, #task-app, #rows, #exam-stage, #homework-stage');
    if (target && !target.matches('.is-enter-right, .is-enter-left, .is-enter-fade')) {
      clearArrival();
      arrival = target.animate([{opacity: .92, transform: 'translateY(2px)'}, {opacity: 1, transform: 'none'}], {duration: 125, easing: 'ease-out'});
    }
  }, {capture: true, signal});
  addEventListener('resize', stop, {passive: true, signal});
  signal.addEventListener('abort', () => { observer.disconnect(); cancelAnimationFrame(frame); clearArrival(); stop(); });
  sync();
  return { sync, relayCrossPage, clearArrival };
}

let controller, beginPress, navApi;
function clearViewTransitionState() {
  delete document.documentElement.dataset.vtDir;
  delete document.documentElement.dataset.vtNoHeader;
  delete document.documentElement.dataset.gpFallbackEnter;
  document.querySelectorAll('.gp-tab-indicator[data-vt-offscreen]').forEach(el => el.removeAttribute('data-vt-offscreen'));
}
function applyPreference() {
  const enabled = document.documentElement.dataset.preset === 'github' && !reducedMotion.matches;
  if (enabled === Boolean(controller)) return;
  if (!enabled) {
    controller.abort();
    controller = null;
    beginPress = null;
    navApi = null;
    clearViewTransitionState();
    return;
  }
  controller = new AbortController();
  beginPress = installPress(controller.signal);
  if (typeof Element.prototype.animate === 'function') navApi = installNavigation(controller.signal);
}

// 跨文档一级页面切换：原生 View Transitions + pageswap/pagereveal 方向判断 + 非支持浏览器首帧接力降级。
function installPageTransitions() {
  let revealObserved = false;
  let lastHandoffAt = 0;

  function pageTransitionsEnabled() {
    return (
      document.documentElement.dataset.preset === 'github' &&
      !reducedMotion.matches &&
      document.body?.dataset.uiPage !== 'login' &&
      !document.body?.classList.contains('exam-focus-mode')
    );
  }
  function headerVisible() {
    const header = document.querySelector('header.gp-global, header.site-header');
    if (!header || header.hidden) return false;
    const rect = header.getBoundingClientRect();
    return rect.height > 0 && rect.top >= -2;
  }
  function syncIndicatorOffscreen() {
    const nav = document.querySelector('.gp-workspace-tabs');
    const indicator = nav?.querySelector('a[aria-current="page"] > .gp-tab-indicator');
    if (!nav || !indicator) return;
    if (nav.hidden) {
      indicator.dataset.vtOffscreen = '1';
      return;
    }
    const nr = nav.getBoundingClientRect();
    const ir = indicator.getBoundingClientRect();
    const visible = ir.width > 0 && ir.height > 0 && ir.right > nr.left + 1 && ir.left < nr.right - 1;
    if (visible) indicator.removeAttribute('data-vt-offscreen');
    else indicator.dataset.vtOffscreen = '1';
  }
  function captureStripState() {
    const nav = document.querySelector('.gp-workspace-tabs');
    if (!nav || nav.hidden) return { scrollLeft: null, marker: null };
    const active = nav.querySelector('a[aria-current="page"]');
    const geom = active ? markerGeometry(active, 'indicator') : null;
    let marker = null;
    if (geom) {
      const nr = nav.getBoundingClientRect();
      if (geom.x + geom.width > nr.left + 1 && geom.x < nr.right - 1) marker = geom;
    }
    return { scrollLeft: nav.scrollLeft, marker };
  }
  function isCrossDocumentNavigation(fromUrl, toUrl) {
    if (!fromUrl || !toUrl) return true;
    try {
      const a = new URL(fromUrl, location.href);
      const b = new URL(toUrl, location.href);
      if (a.origin !== b.origin) return false;
      return a.pathname !== b.pathname || a.search !== b.search;
    } catch {
      return false;
    }
  }
  function shouldAnimate(fromUrl, toUrl, navType = '') {
    if (!pageTransitionsEnabled()) return false;
    if (navType === 'reload') return false;
    if (!fromUrl || isExcludedTransitionUrl(fromUrl)) return false;
    if (toUrl && (isExcludedTransitionUrl(toUrl) || fromUrl === toUrl || !isCrossDocumentNavigation(fromUrl, toUrl))) {
      return false;
    }
    return true;
  }
  function recordHandoff(fromUrl, toUrl = '') {
    const now = Date.now();
    lastHandoffAt = now;
    writeNavTransition({
      fromUrl,
      toUrl,
      fromHref: workspaceHrefForUrl(fromUrl),
      toHref: toUrl ? workspaceHrefForUrl(toUrl) : null,
      direction: toUrl ? workspaceDirection(fromUrl, toUrl) : 'fade',
      ...captureStripState(),
      ts: now,
    });
  }
  function runFallback(handoff) {
    applyPreference();
    if (!handoff || !navApi || !pageTransitionsEnabled()) return;
    if (!shouldAnimate(handoff.fromUrl, location.href)) return;
    navApi.relayCrossPage(handoff);
  }

  addEventListener('pageswap', event => {
    event.viewTransition?.ready?.catch(() => {});
    event.viewTransition?.finished?.catch(() => {});
    const fromUrl = event.activation?.from?.url || location.href;
    const toUrl = event.activation?.entry?.url || '';
    const navType = event.activation?.navigationType || '';
    if (!shouldAnimate(fromUrl, toUrl, navType)) {
      clearNavTransition();
      try { event.viewTransition?.skipTransition(); } catch {}
      return;
    }
    if (!headerVisible()) document.documentElement.dataset.vtNoHeader = '1';
    else delete document.documentElement.dataset.vtNoHeader;
    syncIndicatorOffscreen();
    recordHandoff(fromUrl, toUrl);
  });

  addEventListener('pagereveal', event => {
    revealObserved = true;
    const handoff = consumeNavTransition();
    delete document.documentElement.dataset.vtNoHeader;
    document.querySelectorAll('.gp-tab-indicator[data-vt-offscreen]').forEach(el => el.removeAttribute('data-vt-offscreen'));
    if (event.viewTransition) {
      event.viewTransition.ready?.catch(() => {});
      const cleanup = () => {
        clearViewTransitionState();
        navApi?.sync();
      };
      event.viewTransition.finished?.then(cleanup, cleanup);
      const activation = window.navigation?.activation;
      const fromUrl = activation?.from?.url || handoff?.fromUrl || '';
      const toUrl = activation?.entry?.url || location.href;
      const navType = activation?.navigationType || '';
      if (!shouldAnimate(fromUrl, toUrl, navType)) {
        try { event.viewTransition.skipTransition(); } catch {}
        delete document.documentElement.dataset.vtDir;
        return;
      }
      if (!headerVisible()) document.documentElement.dataset.vtNoHeader = '1';
      syncIndicatorOffscreen();
      const direction = fromUrl ? workspaceDirection(fromUrl, toUrl) : (handoff?.direction || 'fade');
      document.documentElement.dataset.vtDir = direction;
      return;
    }
    runFallback(handoff);
  });

  addEventListener('pageshow', event => {
    if (event.persisted) clearViewTransitionState();
  });

  // 兼容不支持 pageswap 的浏览器与编程式跳转，在离开前记录激活标签位置与方向。
  addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!pageTransitionsEnabled()) return;
    const link = event.target?.closest?.('a[href]');
    if (!link || link.hasAttribute('download')) return;
    const target = link.getAttribute('target');
    if (target && target !== '_self') return;
    const href = link.getAttribute('href');
    if (!href || href.startsWith('#') || href.startsWith('javascript:') || href.startsWith('mailto:')) return;
    let dest;
    try { dest = new URL(link.href, location.href); } catch { return; }
    if (!shouldAnimate(location.href, dest.href)) return;
    recordHandoff(location.href, dest.href);
  });

  addEventListener('pagehide', () => {
    if (!pageTransitionsEnabled()) return;
    if (Date.now() - lastHandoffAt < 150) return;
    recordHandoff(location.href, '');
  });

  if (!('onpagereveal' in window)) {
    queueMicrotask(() => {
      if (!revealObserved) runFallback(consumeNavTransition());
    });
  }
}

// The OS can change its preference between frames, before the media query's change event.
function startPress(event, keyboard = false) {
  applyPreference();
  beginPress?.(event, keyboard);
}
addEventListener('pointerdown', event => {
  if (event.isPrimary && event.button === 0) startPress(event);
}, {capture: true, passive: true});
addEventListener('keydown', event => {
  if (!event.repeat && (event.key === 'Enter' || event.key === ' ')) startPress(event, true);
}, {capture: true, passive: true});
reducedMotion.addEventListener('change', applyPreference);
addEventListener('gitpolar:appearance', applyPreference);
applyPreference();
installPageTransitions();
