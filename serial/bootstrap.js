(() => {
  const LOCAL_PREFS_KEY = 'serialweb:prefs';
  const browserThemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
  let initialPrefs = null;
  try {
    const raw = localStorage.getItem(LOCAL_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') initialPrefs = parsed;
    }
  } catch {}
  const gpMode = window.GitpolarAppearance?.current?.colorMode;
  const prefTheme = gpMode || initialPrefs?.theme || 'system';
  const resolved = prefTheme === 'system' ? (browserThemeQuery.matches ? 'dark' : 'light') : prefTheme;
  window.__serialWebInitialPrefs = initialPrefs;
  window.__serialWebInitialTheme = resolved;

  const initRoot = () => {
    const root = document.getElementById('serialweb-root');
    if (!root) return;
    const compact = window.innerWidth <= 720;
    const layout = initialPrefs?.layout || {};
    const modules = initialPrefs?.modules || {};
    const host = window.location.hostname;
    const localRuntime = window.location.protocol === 'file:'
      || Boolean(window.__STANDROBOT_OFFLINE_STANDALONE)
      || host === 'localhost'
      || host === '127.0.0.1'
      || host === '::1'
      || host === '[::1]';
    root.classList.toggle('theme-dark', resolved === 'dark');
    root.classList.toggle('compact-single', compact);
    root.classList.toggle('layout-expanded', initialPrefs?.robotWorkspaceVersion === 1 ? Boolean(layout.expanded) : true);
    root.classList.toggle('sidebar-collapsed', !compact && Boolean(layout.sidebarCollapsed));
    root.classList.toggle('parser-results-expanded', Boolean(layout.parserResultsExpanded));
    root.classList.toggle('send-extension-restoring', Boolean(modules.autoSendOpen || modules.conditionSendOpen || modules.presetSendOpen));
    root.classList.toggle('send-auto-restoring', Boolean(modules.autoSendOpen));
    root.classList.toggle('send-condition-restoring', Boolean(modules.conditionSendOpen));
    root.classList.toggle('send-preset-restoring', Boolean(modules.presetSendOpen));
    root.classList.toggle('runtime-local', localRuntime);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initRoot, { once: true });
  } else {
    initRoot();
  }
})();
