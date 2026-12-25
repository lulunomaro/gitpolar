/**
 * Online-only bootstrap: LAN HTTPS root certificate setup dialog & scoped readiness probe,
 * HTTP-origin return navigation preservation, and /api/session authentication guard.
 * Zero top-level side effects so esbuild completely tree-shakes this module in offline builds.
 */

import { writeClipboardText } from '../../ui/core/clipboard.js';
import { createScope } from '../../ui/core/lifecycle.js';

export function createOnlineBootstrap(ctx) {
  const { refs, doc, win, scope } = ctx;
  const onlineScope = createScope({ doc });
  scope.add(() => onlineScope.dispose());

  let stopCertProbe = null;

  function isHttpLanHost() {
    return !win.isSecureContext
      && win.location.protocol === 'http:'
      && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(win.location.hostname);
  }

  function getUnsupportedHint() {
    if (!isHttpLanHost()) return null;
    return {
      statusText: '首次需安装证书启用串口',
      buttonText: '安装证书并连接串口',
      buttonTitle: '首次使用自动下载安装内网证书，完成后自动进入 HTTPS 打开 COM 串口',
    };
  }

  function onUnsupportedConnect() {
    if (!isHttpLanHost()) return false;
    if (typeof win.__standrobotOpenCertSetup === 'function') {
      win.__standrobotOpenCertSetup(true);
    } else {
      win.location.assign(`https://${win.location.hostname}${win.location.pathname}${win.location.search}${win.location.hash}`);
    }
    return true;
  }

  function clearCertProbe() {
    if (typeof stopCertProbe === 'function') {
      stopCertProbe();
      stopCertProbe = null;
    }
  }

  function init() {
    const httpsBanner = doc.getElementById('serial-https-banner');
    const httpsLink = doc.getElementById('serial-https-link');
    const certDialog = doc.getElementById('serial-cert-dialog');
    const certStatusBox = doc.getElementById('serial-cert-status');
    const certStatusText = doc.getElementById('serial-cert-status-text');
    const certCopyPsBtn = doc.getElementById('cert-copy-ps-btn');
    const certCloseBtn = doc.getElementById('serial-cert-close');
    const certBannerBtn = doc.getElementById('serial-open-cert-guide');

    const triggerCertInstallerDownload = () => {
      const link = doc.createElement('a');
      link.href = '/serial/install-lan-ca.cmd';
      link.download = '安装standrobot串口证书.cmd';
      link.style.display = 'none';
      doc.body.appendChild(link);
      link.click();
      onlineScope.setTimeout(() => link.remove(), 1000);
    };

    if (win.location.protocol === 'https:') {
      const curParams = new URLSearchParams(win.location.search);
      if (curParams.get('fromHttp') === '1') {
        try { win.sessionStorage.setItem('gitpolar:serial-from-http', '1'); } catch {}
        curParams.delete('fromHttp');
        const cleanSearch = curParams.toString();
        const cleanUrl = win.location.pathname + (cleanSearch ? `?${cleanSearch}` : '') + win.location.hash;
        try { win.history.replaceState(null, '', cleanUrl); } catch {}
      }
      onlineScope.on(doc, 'click', (e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        let cameFromHttp = false;
        try { cameFromHttp = win.sessionStorage.getItem('gitpolar:serial-from-http') === '1'; } catch {}
        if (!cameFromHttp) return;
        const a = e.target instanceof Element
          ? e.target.closest('.gp-global a[href], #gp-navigation a[href], #gp-account a[href]')
          : null;
        if (!a) return;
        const rawHref = a.getAttribute('href') || '';
        if (!rawHref.startsWith('/') || rawHref.startsWith('//') || /^\/serial(?:\/|$)/.test(rawHref)) return;
        e.preventDefault();
        win.location.assign(`http://${win.location.hostname}${rawHref}`);
      });
    }

    if (httpsBanner && httpsLink && isHttpLanHost()) {
      const targetObj = new URL(`https://${win.location.hostname}${win.location.pathname}${win.location.search}${win.location.hash}`);
      targetObj.searchParams.set('fromHttp', '1');
      const targetUrl = targetObj.href;
      const probeUrl = `https://${win.location.hostname}/api/health`;
      httpsLink.href = targetUrl;
      let probing = false;

      const probeHttpsReady = async () => {
        if (probing || onlineScope.disposed) return false;
        probing = true;
        try {
          const res = await fetch(probeUrl, { mode: 'cors', credentials: 'omit', cache: 'no-store' });
          if (res.ok) {
            clearCertProbe();
            if (certStatusBox) certStatusBox.classList.add('is-ready');
            if (certStatusText) certStatusText.textContent = '证书已信任生效，正在自动进入 HTTPS 串口工作台…';
            win.location.replace(targetUrl);
            return true;
          }
        } catch {}
        probing = false;
        return false;
      };

      win.__standrobotOpenCertSetup = async (downloadNow = false) => {
        if (await probeHttpsReady()) return;
        if (downloadNow) triggerCertInstallerDownload();
        if (certDialog && !certDialog.open) {
          try { certDialog.showModal(); } catch { certDialog.setAttribute('open', ''); }
        }
      };

      if (certBannerBtn) {
        onlineScope.on(certBannerBtn, 'click', (e) => {
          e.preventDefault();
          win.__standrobotOpenCertSetup(true);
        });
      }
      if (certCloseBtn) {
        onlineScope.on(certCloseBtn, 'click', () => {
          certDialog?.close?.();
        });
      }
      if (certDialog) {
        onlineScope.on(certDialog, 'click', (e) => {
          if (e.target === certDialog) certDialog.close();
        });
      }
      if (certCopyPsBtn) {
        onlineScope.on(certCopyPsBtn, 'click', async () => {
          const cmd = `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm http://${win.location.host}/serial/install-lan-ca.ps1 | iex"`;
          const copied = await writeClipboardText(cmd, { host: certDialog || null, win, doc, nav: win.navigator });
          if (copied) {
            ctx.toast('已复制一键安装命令', '', 'success');
          } else {
            win.prompt('复制以下一键安装命令（按 Win + R 粘贴回车运行）：', cmd);
          }
        });
      }

      probeHttpsReady().then((upgraded) => {
        if (upgraded || onlineScope.disposed) return;
        httpsBanner.hidden = false;
        // Open guided certificate dialog without auto-triggering a .cmd download (avoids Edge SmartScreen warnings)
        if (certDialog && !certDialog.open) {
          try { certDialog.showModal(); } catch {}
        }
        clearCertProbe();
        stopCertProbe = onlineScope.setInterval(async () => {
          if (doc.visibilityState === 'visible' && await probeHttpsReady()) {
            clearCertProbe();
          }
        }, 1800);
        onlineScope.on(win, 'focus', () => { probeHttpsReady(); });
      });
    }

    if (win.location.protocol !== 'file:' && !win.__STANDROBOT_OFFLINE_STANDALONE) {
      fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (onlineScope.disposed) return;
          if (!data) return;
          if (!data.user) {
            win.location.replace(`/login/?returnTo=${encodeURIComponent(win.location.pathname + win.location.search)}`);
            return;
          }
          if (data.user.personalOnly) {
            const teamNotice = doc.getElementById('serial-team-notice');
            if (teamNotice) teamNotice.hidden = false;
            if (refs.connectBtn) refs.connectBtn.disabled = true;
            if (refs.mcpBridgeField) refs.mcpBridgeField.hidden = true;
            return;
          }
          ctx.mcp?.initForAuthenticatedUser();
          ctx.serial.tryInitialSerialConnectPrompt();
        })
        .catch(() => {
          if (!onlineScope.disposed) {
            ctx.serial.tryInitialSerialConnectPrompt();
          }
        });
    } else {
      ctx.serial.tryInitialSerialConnectPrompt();
    }
  }

  return {
    init,
    getUnsupportedHint,
    onUnsupportedConnect,
    dispose: () => onlineScope.dispose(),
  };
}
