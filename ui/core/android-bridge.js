/**
 * Unified Android WebView bridge detection, capability matrix, and safe action wrappers.
 * Driven by structured getInfo() + numeric versionCode rather than scattered UA version regexes.
 */

const MIN_DOCK_TOGGLE_VERSION_CODE = 6; // v1.0.5+ provides setDockEnabled
const MIN_BATTERY_SETTINGS_VERSION_CODE = 7; // v1.0.6+ provides openBatterySettings
const ANDROID_UA_RE = /GitpolarAndroid\//i;

function rawBridge(win = globalThis.window) {
  const bridge = win?.GitpolarAndroid;
  return bridge && typeof bridge === 'object' ? bridge : null;
}

function parseVersionCode(value) {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : 0;
}

function parseBridgeInfo(bridge) {
  if (!bridge || typeof bridge.getInfo !== 'function') return null;
  try {
    const raw = bridge.getInfo();
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Detect whether the current environment is the Gitpolar Android WebView app.
 */
export function isAndroidApp(win = globalThis.window, nav = globalThis.navigator) {
  if (rawBridge(win)) return true;
  return ANDROID_UA_RE.test(String(nav?.userAgent || ''));
}

/**
 * Read structured bridge metadata and normalized feature capabilities.
 * Returns null in plain browsers; returns a safe legacy fallback object for older Android shells.
 */
export function getAndroidBridgeInfo(win = globalThis.window, nav = globalThis.navigator) {
  const bridge = rawBridge(win);
  const parsed = parseBridgeInfo(bridge);
  if (parsed) {
    const versionCode = parseVersionCode(parsed.versionCode);
    const hasDockCap =
      typeof bridge.setDockEnabled === 'function' &&
      (versionCode === 0 || versionCode >= MIN_DOCK_TOGGLE_VERSION_CODE);
    const hasBatteryCap =
      typeof bridge.openBatterySettings === 'function' &&
      (versionCode === 0 || versionCode >= MIN_BATTERY_SETTINGS_VERSION_CODE);

    return {
      ...parsed,
      versionCode,
      legacyBridge: false,
      capabilities: {
        dockToggle: hasDockCap,
        bgPush: typeof bridge.setBgPushEnabled === 'function',
        testNotify: typeof bridge.sendTestNotification === 'function',
        notifySettings: typeof bridge.openNotificationSettings === 'function',
        batterySettings: hasBatteryCap,
        keepAliveSettings: typeof bridge.openKeepAliveSettings === 'function',
        checkUpdate: typeof bridge.checkUpdate === 'function',
      },
    };
  }

  if (!isAndroidApp(win, nav)) return null;

  return {
    versionName: '1.0.x',
    versionCode: 0,
    legacyBridge: true,
    dockEnabled: true,
    bgPushEnabled: true,
    notificationsEnabled: false,
    batteryUnrestricted: false,
    pushStatus: '请升级至最新客户端以同步系统权限与隐藏 Dock 栏',
    capabilities: {
      dockToggle: false,
      bgPush: false,
      testNotify: false,
      notifySettings: false,
      batterySettings: false,
      keepAliveSettings: false,
      checkUpdate: typeof bridge?.checkUpdate === 'function',
    },
  };
}

/**
 * Toggle the native bottom floating glass Dock bar.
 * Returns true if invoked on a capable bridge, false otherwise.
 */
export function setAndroidDockEnabled(enabled, win = globalThis.window) {
  const bridge = rawBridge(win);
  const info = getAndroidBridgeInfo(win, null);
  if (!bridge || !info?.capabilities?.dockToggle || typeof bridge.setDockEnabled !== 'function') {
    return false;
  }
  try {
    bridge.setDockEnabled(Boolean(enabled));
    return true;
  } catch {
    return false;
  }
}

/**
 * Toggle background live notification push in the Android client.
 */
export function setAndroidBgPushEnabled(enabled, win = globalThis.window) {
  const bridge = rawBridge(win);
  if (!bridge || typeof bridge.setBgPushEnabled !== 'function') return false;
  try {
    bridge.setBgPushEnabled(Boolean(enabled));
    return true;
  } catch {
    return false;
  }
}

/**
 * Open Android system notification settings for the app.
 */
export function openAndroidNotificationSettings(win = globalThis.window) {
  const bridge = rawBridge(win);
  if (!bridge || typeof bridge.openNotificationSettings !== 'function') return false;
  try {
    bridge.openNotificationSettings();
    return true;
  } catch {
    return false;
  }
}

/**
 * Open Android battery optimization settings when supported (v1.0.6+ / versionCode >= 7),
 * falling back to OEM keep-alive / autostart settings on older clients.
 */
export function openAndroidBatteryOrKeepAliveSettings(win = globalThis.window) {
  const bridge = rawBridge(win);
  if (!bridge) return false;
  const info = getAndroidBridgeInfo(win, null);
  if (info?.capabilities?.batterySettings && typeof bridge.openBatterySettings === 'function') {
    try {
      bridge.openBatterySettings();
      return true;
    } catch {
      return false;
    }
  }
  if (typeof bridge.openKeepAliveSettings === 'function') {
    try {
      bridge.openKeepAliveSettings();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Trigger the native Android in-app online update check.
 */
export function triggerAndroidUpdateCheck(win = globalThis.window) {
  const bridge = rawBridge(win);
  if (!bridge || typeof bridge.checkUpdate !== 'function') return false;
  try {
    bridge.checkUpdate();
    return true;
  } catch {
    return false;
  }
}

/**
 * Ask the Android client to dispatch a delayed test notification.
 */
export function sendAndroidTestNotification(win = globalThis.window) {
  const bridge = rawBridge(win);
  if (!bridge || typeof bridge.sendTestNotification !== 'function') return false;
  try {
    bridge.sendTestNotification();
    return true;
  } catch {
    return false;
  }
}

/**
 * Notify the Android WebView shell that the user logged out so background push stops cleanly.
 */
export function notifyAndroidLogout(win = globalThis.window) {
  const bridge = rawBridge(win);
  if (!bridge || typeof bridge.onLogout !== 'function') return false;
  try {
    bridge.onLogout();
    return true;
  } catch {
    return false;
  }
}
