/* GitHub preset views facade (works alongside workspace tabs including standrobot串口). Existing repository/CAD tools remain the source of actions. */

import { createGithubCache } from './github/cache.js';
import { renderDashboard } from './github/dashboard.js';
import {
  handleAvatarReset,
  handleAvatarUpload,
  handleProfileSubmit,
  openPinsDialog,
  renderProfilePage,
} from './github/profile.js';
import {
  getPullCount,
  queryText,
  renderFilesPage,
  renderIssuePage,
  renderPullPage,
  renderRepositoryOverview,
} from './github/repo-tabs.js';
import {
  handleSettingsAction,
  handleSettingsSubmit,
  renderSettingsPage,
} from './github/settings.js';

export function createGithubApp(env = {}) {
  const getWin = () => (env.window !== undefined ? env.window : globalThis.window);
  const getDoc = () => (env.document !== undefined ? env.document : globalThis.document);
  const getLoc = () => (env.location !== undefined ? env.location : globalThis.location);
  const getAppearance = () => (env.appearance !== undefined ? env.appearance : getWin()?.GitpolarAppearance);

  const cache = createGithubCache(env);
  const isGithub = () => getAppearance()?.current?.preset === 'github';

  const onOutsideClick = (e) => {
    const doc = getDoc();
    for (const menu of doc?.querySelectorAll?.('.gh-list-filter[open]') || []) {
      if (!menu.contains(e.target)) menu.open = false;
    }
  };

  const onEscapeKey = (e) => {
    if (e.key !== 'Escape') return;
    const doc = getDoc();
    for (const menu of doc?.querySelectorAll?.('.gh-list-filter[open]') || []) {
      menu.open = false;
      menu.querySelector('summary')?.focus?.();
    }
  };

  const onActionClick = async (e) => {
    const target = e.target;
    if (target?.id === 'gh-avatar-reset' && cache.current) {
      await handleAvatarReset(cache.current);
      return;
    }
    const b = target?.closest?.('[data-gh-action]');
    if (!b || !cache.current) return;
    const c = cache.current;
    const action = b.dataset.ghAction;
    if (action === 'pins') {
      openPinsDialog(c, cache, env);
      return;
    }
    b.disabled = true;
    try {
      await handleSettingsAction(action, b, c, cache, env);
    } catch (err) {
      c.notify(err.message);
    } finally {
      b.disabled = false;
    }
  };

  const onFormSubmit = async (e) => {
    const form = e.target;
    if (!form) return;
    if (form.id === 'gh-list-search') {
      e.preventDefault();
      const loc = getLoc();
      if (loc) {
        loc.hash = form.dataset.href + '?' + new URLSearchParams({ q: queryText(new FormData(form).get('q'), false) });
      }
      return;
    }
    const c = cache.current;
    if (!c) return;
    if (
      form.classList?.contains('gh-aa-note-form') ||
      form.id === 'gh-mcp-token-form' ||
      form.id === 'gh-token-form'
    ) {
      e.preventDefault();
      await handleSettingsSubmit(form, c, cache);
      return;
    }
    if (form.id === 'gh-profile-form' || form.id === 'gh-pins-form') {
      e.preventDefault();
      await handleProfileSubmit(form, c, cache);
    }
  };

  const onInput = (e) => {
    const id = e.target?.id;
    if (id !== 'gh-side-search' && id !== 'gh-profile-repo-search') return;
    const doc = getDoc();
    const host = doc?.querySelector?.(id === 'gh-side-search' ? '#gh-side-repos' : '#gh-profile-repos');
    const q = String(e.target.value || '').toLowerCase();
    for (const [index, row] of Array.from(host?.children || []).entries()) {
      row.hidden = q ? !row.textContent.toLowerCase().includes(q) : id === 'gh-side-search' && index >= 7;
    }
  };

  const onChange = async (e) => {
    const target = e.target;
    if (!target) return;
    const loc = getLoc();
    if (target.id === 'gh-list-sort' && loc) {
      const parts = (loc.hash || '').split('?');
      const q = new URLSearchParams(parts[1]);
      q.set('q', (q.get('q') || 'is:issue state:open').replace(/(?:^|\s)sort:\S+/g, '') + ' sort:' + target.value);
      loc.hash = parts[0] + '?' + q;
      return;
    }
    if (target.id === 'gh-contribution-year' && loc) {
      const path = (loc.hash || '').split('?')[0];
      const query = new URLSearchParams((loc.hash || '').split('?')[1]);
      if (target.value) query.set('year', target.value);
      else query.delete('year');
      loc.hash = path + '?' + query;
      return;
    }
    if (target.id === 'gh-feed-filter' && cache.current) {
      cache.feed = target.value;
      cache.current.rerender();
      return;
    }
    if (target.id === 'gh-mcp-snippet-token' && cache.current) {
      cache.selectedMcpTokenId = target.value;
      cache.current.rerender();
      return;
    }
    if (target.id === 'gh-avatar-upload' && cache.current) {
      await handleAvatarUpload(target, cache.current, env);
    }
  };

  const onAndroidResume = () => {
    if (cache.current) cache.current.rerender();
  };

  const onVisibilityChange = () => {
    const doc = getDoc();
    const loc = getLoc();
    if (!doc?.hidden && cache.current && /^#\/settings(?:\/|$)/.test(loc?.hash || '')) {
      cache.current.rerender();
    }
  };

  const doc = getDoc();
  const win = getWin();
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('click', onOutsideClick);
    doc.addEventListener('keydown', onEscapeKey);
    doc.addEventListener('click', onActionClick);
    doc.addEventListener('submit', onFormSubmit);
    doc.addEventListener('input', onInput);
    doc.addEventListener('change', onChange);
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('gitpolar:android-resume', onAndroidResume);
  }

  return {
    isGithub,
    dashboard: (c) => renderDashboard(c, cache, env),
    profilePage: (c, username, tab = 'overview') => renderProfilePage(c, cache, username, tab, env),
    settings: (c, section = 'appearance') => renderSettingsPage(c, cache, section, env),
    pullPage: (c, repoName = '') => renderPullPage(c, cache, repoName, env),
    issuePage: (c, repoName = '') => renderIssuePage(c, cache, repoName, env),
    repositoryOverview: (c, repo, tab) => renderRepositoryOverview(c, cache, repo, tab),
    pullCount: (c, repo) => getPullCount(c, cache, repo),
    files: (c) => renderFilesPage(c, cache),
    invalidate() {
      cache.invalidateAll();
    },
    dispose() {
      cache.invalidateAll();
      cache.current = null;
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('click', onOutsideClick);
        doc.removeEventListener('keydown', onEscapeKey);
        doc.removeEventListener('click', onActionClick);
        doc.removeEventListener('submit', onFormSubmit);
        doc.removeEventListener('input', onInput);
        doc.removeEventListener('change', onChange);
        doc.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('gitpolar:android-resume', onAndroidResume);
      }
    },
  };
}

const defaultGithubApp =
  typeof window !== 'undefined' && typeof document !== 'undefined'
    ? createGithubApp()
    : null;

if (defaultGithubApp && typeof window !== 'undefined') {
  window.GitpolarGithub = defaultGithubApp;
}

export const isGithub = () => Boolean(defaultGithubApp?.isGithub());
export const dashboard = (...args) => defaultGithubApp?.dashboard(...args);
export const profilePage = (...args) => defaultGithubApp?.profilePage(...args);
export const settings = (...args) => defaultGithubApp?.settings(...args);
export const pullPage = (...args) => defaultGithubApp?.pullPage(...args);
export const issuePage = (...args) => defaultGithubApp?.issuePage(...args);
export const repositoryOverview = (...args) => defaultGithubApp?.repositoryOverview(...args);
export const pullCount = (...args) => defaultGithubApp?.pullCount(...args);
export const files = (...args) => defaultGithubApp?.files(...args);
export const invalidate = () => defaultGithubApp?.invalidate();
export default defaultGithubApp;
