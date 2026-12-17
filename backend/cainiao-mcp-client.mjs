import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { dataRoot, root } from './config.mjs';
import { fail } from './auth.mjs';
import { closeWebQrSession } from './cainiao-web-login.mjs';

const bundledServerScript = resolve(root, 'tools', 'cainiao-mcp', 'dist', 'server.js');
const bundledOpenLoginScript = resolve(root, 'tools', 'cainiao-mcp', 'dist', 'cli', 'open-login-browser.js');
const bundledSdkMarker = resolve(root, 'tools', 'cainiao-mcp', 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json');

export function resolveMcpRuntime(user, { allowShared = false } = {}) {
  const httpUrl = process.env.CAINIAO_MCP_URL?.trim() || '';
  if (httpUrl) {
    return {
      configured: true,
      transport: 'http',
      shared: true,
      canOperate: Boolean(allowShared),
      url: httpUrl,
      token: process.env.CAINIAO_MCP_TOKEN?.trim() || '',
      label: '远程菜鸟 MCP 服务 (HTTP)',
    };
  }

  const sharedMode = Boolean(
    process.env.CAINIAO_MCP_SHARED_PROFILE === 'true' ||
    process.env.PACKAGE_ASSISTANT_CDP_URL?.trim()
  );

  const customCmd = process.env.CAINIAO_MCP_COMMAND?.trim() || '';
  if (customCmd) {
    let customArgs = [];
    const rawArgs = process.env.CAINIAO_MCP_ARGS?.trim() || '';
    if (rawArgs) {
      if (rawArgs.startsWith('[')) {
        try { customArgs = JSON.parse(rawArgs); } catch { fail(500, 'CAINIAO_MCP_ARGS JSON 格式无效。'); }
      } else {
        customArgs = rawArgs.split(/\s+/).filter(Boolean);
      }
    }
    const userBase = join(dataRoot, 'cainiao-mcp', `user-${user.id}`);
    return {
      configured: true,
      transport: 'stdio',
      shared: sharedMode,
      canOperate: sharedMode ? Boolean(allowShared) : true,
      command: customCmd,
      args: customArgs,
      userDir: userBase,
      label: '自定义菜鸟 MCP 进程 (stdio)',
    };
  }

  if (existsSync(bundledServerScript) && existsSync(bundledSdkMarker)) {
    const baseDir = sharedMode
      ? resolve(root, 'tools', 'cainiao-mcp')
      : join(dataRoot, 'cainiao-mcp', `user-${user.id}`);
    return {
      configured: true,
      transport: 'stdio',
      shared: sharedMode,
      canOperate: sharedMode ? Boolean(allowShared) : true,
      command: process.execPath,
      args: [bundledServerScript],
      userDir: baseDir,
      bundled: true,
      label: '内置菜鸟包裹 MCP (parcel-pilot-mcp)',
    };
  }

  return {
    configured: false,
    transport: 'ingest',
    shared: false,
    canOperate: true,
    label: '待配置本地或远程菜鸟 MCP（支持客户端推送或短信解析）',
  };
}

function unwrapToolResult(result) {
  if (!result || typeof result !== 'object') return {};
  if (result.isError) {
    const msg = result.content?.find(c => c?.type === 'text')?.text || '菜鸟 MCP 工具执行失败。';
    fail(502, msg);
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const textItem = Array.isArray(result.content) ? result.content.find(c => c?.type === 'text' && typeof c.text === 'string') : null;
  if (textItem) {
    try { return JSON.parse(textItem.text); } catch { return { text: textItem.text }; }
  }
  return result;
}

async function callHttpMcp(runtime, toolName, toolArgs, timeoutMs) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(runtime.token ? { Authorization: `Bearer ${runtime.token}` } : {}),
  };

  async function rpc(method, params, id) {
    const body = JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, ...(params !== undefined ? { params } : {}) });
    let res;
    try {
      res = await fetch(runtime.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      fail(502, `无法连接菜鸟 MCP 服务：${error.message}`);
    }
    if (id === undefined && (res.status === 202 || res.status === 204)) return null;
    if (!res.ok) fail(502, `菜鸟 MCP 服务返回 HTTP ${res.status}。`);
    const contentType = res.headers.get('content-type') || '';
    const raw = await res.text();
    let payload;
    if (contentType.includes('text/event-stream')) {
      const dataLines = raw.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).filter(Boolean);
      payload = dataLines.length ? JSON.parse(dataLines.at(-1)) : null;
    } else {
      payload = raw ? JSON.parse(raw) : null;
    }
    if (payload?.error) fail(502, payload.error.message || '菜鸟 MCP 调用返回错误。');
    return payload?.result;
  }

  await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'gitpolar-procurement', version: '0.7.0' },
  }, 1);
  await rpc('notifications/initialized', undefined, undefined).catch(() => {});
  const result = await rpc('tools/call', { name: toolName, arguments: toolArgs || {} }, 2);
  return unwrapToolResult(result);
}

function buildChildEnv(runtime, { dataDir, profileDir, artifactDir }) {
  const childEnv = {
    ...process.env,
    PACKAGE_ASSISTANT_DATA_DIR: dataDir,
    PACKAGE_ASSISTANT_PROFILE_DIR: profileDir,
    PACKAGE_ASSISTANT_ARTIFACT_DIR: artifactDir,
    PACKAGE_ASSISTANT_HEADLESS: process.env.PACKAGE_ASSISTANT_HEADLESS || 'true',
    PACKAGE_ASSISTANT_TIMEZONE: 'Asia/Shanghai',
  };
  // Never leak a host-level shared CDP endpoint into per-user isolated sessions
  if (!runtime.shared) {
    delete childEnv.PACKAGE_ASSISTANT_CDP_URL;
  }
  return childEnv;
}

async function callStdioMcp(runtime, toolName, toolArgs, timeoutMs) {
  const dataDir = join(runtime.userDir, 'data');
  const profileDir = join(runtime.userDir, 'browser-profiles');
  const artifactDir = join(runtime.userDir, 'var');
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(artifactDir, { recursive: true }),
  ]);

  return new Promise((resolveCall, rejectCall) => {
    const child = spawn(runtime.command, runtime.args, {
      cwd: resolve(root, 'tools', 'cainiao-mcp'),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildChildEnv(runtime, { dataDir, profileDir, artifactDir }),
    });

    let settled = false;
    let stderrText = '';
    let stdoutBuf = Buffer.alloc(0);
    const pending = new Map();

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch {}
      try { if (child.exitCode === null) child.kill(); } catch {}
      if (err) rejectCall(err);
      else resolveCall(value);
    };

    // Prevent unhandled EPIPE if the child exits while we are writing to stdin
    child.stdin.on('error', err => {
      if (!settled) {
        const e = new Error(`菜鸟 MCP 输入管道中断：${err.message}`);
        e.status = 502;
        finish(e);
      }
    });

    const timer = setTimeout(() => {
      const e = new Error('调用菜鸟 MCP 超时，请检查网络或浏览器登录状态。');
      e.status = 504;
      finish(e);
    }, timeoutMs);

    child.on('error', err => {
      const e = new Error(`启动菜鸟 MCP 失败：${err.message}`);
      e.status = 502;
      finish(e);
    });

    child.stderr.on('data', chunk => {
      if (stderrText.length < 4096) stderrText += chunk.toString('utf8');
    });

    child.stdout.on('data', chunk => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
      while (true) {
        const nl = stdoutBuf.indexOf(0x0a);
        if (nl < 0) break;
        const line = stdoutBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
        stdoutBuf = stdoutBuf.subarray(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && msg.id !== undefined && pending.has(msg.id)) {
          const resolver = pending.get(msg.id);
          pending.delete(msg.id);
          resolver(msg);
        }
      }
    });

    child.on('close', code => {
      if (!settled) {
        const e = new Error(`菜鸟 MCP 进程异常退出 (${code})${stderrText ? '：' + stderrText.trim().slice(0, 240) : ''}`);
        e.status = 502;
        finish(e);
      }
    });

    function sendRpc(method, params, id) {
      if (settled || child.stdin.destroyed) return Promise.resolve(null);
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        ...(id !== undefined ? { id } : {}),
        method,
        ...(params !== undefined ? { params } : {}),
      }) + '\n';
      child.stdin.write(payload);
      if (id === undefined) return Promise.resolve(null);
      return new Promise(res => pending.set(id, res));
    }

    (async () => {
      const initMsg = await sendRpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'gitpolar-procurement', version: '0.7.0' },
      }, 1);
      if (initMsg?.error) {
        const e = new Error(initMsg.error.message || 'MCP 初始化失败');
        e.status = 502;
        return finish(e);
      }
      await sendRpc('notifications/initialized');
      const callMsg = await sendRpc('tools/call', { name: toolName, arguments: toolArgs || {} }, 2);
      if (callMsg?.error) {
        const e = new Error(callMsg.error.message || `调用 MCP 工具 ${toolName} 失败`);
        e.status = 502;
        return finish(e);
      }
      try {
        finish(null, unwrapToolResult(callMsg?.result));
      } catch (err) {
        finish(err);
      }
    })().catch(err => finish(err));
  });
}

/**
 * On interactive desktop hosts (Windows/macOS or Linux with DISPLAY), spawns a detached visible
 * browser login session tied to this user's isolated profile so QR scan + verification persists!
 */
export async function launchInteractiveLoginIfAvailable(runtime, provider) {
  const hasDesktop = process.platform === 'win32' || process.platform === 'darwin' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  if (!hasDesktop || !runtime.bundled || !runtime.userDir || !existsSync(bundledOpenLoginScript)) return false;
  if (process.env.NODE_ENV === 'test') return false;

  const dataDir = join(runtime.userDir, 'data');
  const profileDir = join(runtime.userDir, 'browser-profiles');
  const artifactDir = join(runtime.userDir, 'var');
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(artifactDir, { recursive: true }),
  ]);

  const child = spawn(process.execPath, [bundledOpenLoginScript, provider], {
    cwd: resolve(root, 'tools', 'cainiao-mcp'),
    detached: true,
    windowsHide: false,
    stdio: 'ignore',
    env: buildChildEnv(runtime, { dataDir, profileDir, artifactDir }),
  });
  child.on('error', err => console.error('菜鸟登录进程启动失败:', err?.message || err));
  child.unref();
  return true;
}

export async function callCainiaoMcpTool(user, toolName, args = {}, { allowShared = false, timeoutMs = 45_000 } = {}) {
  const runtime = resolveMcpRuntime(user, { allowShared });
  if (!runtime.configured) {
    fail(503, '当前服务器尚未配置菜鸟 MCP 进程或地址；可先配置 CAINIAO_MCP_URL，或在本机运行 tools/cainiao-mcp/sync-to-nas.ps1 推送包裹。');
  }
  if (!runtime.canOperate) {
    fail(403, '当前共享菜鸟 MCP 通道仅限采购总负责人或管理员触发同步；个人包裹请使用本机推送或短信解析录入。');
  }
  if (runtime.transport === 'http') {
    return callHttpMcp(runtime, toolName, args, timeoutMs);
  }
  await closeWebQrSession(user.id);
  return callStdioMcp(runtime, toolName, args, timeoutMs);
}

export async function readLoginScreenshot(screenshotPath, allowedRoot) {
  if (!screenshotPath || typeof screenshotPath !== 'string' || !allowedRoot) return null;
  try {
    const [allowedReal, targetReal] = await Promise.all([realpath(allowedRoot), realpath(screenshotPath)]);
    const rel = relative(allowedReal, targetReal);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    const info = await stat(targetReal);
    if (!info.isFile() || info.size <= 0 || info.size > 4 * 1024 * 1024) return null;
    const bytes = await readFile(targetReal);
    return `data:image/png;base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}
