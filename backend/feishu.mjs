import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { db, getAccountAccess, getUser, hasSuperAdminPolicy, now } from './store.mjs';
import { feishuPolicy } from './feishu-access.mjs';
import { origin, originAliases, feishuLoginOrigins, personalWorkspacesEnabled } from './config.mjs';
import { requestOrigin, sharesHttpHostname } from './request-origin.mjs';
import { claimDirectorySubject, markDirectoryLogin } from './feishu-directory.mjs';
import { authenticate, random, cookie, cookies, setCookie, newSession, fail } from './auth.mjs';
import { runTx } from './core/tx.mjs';

const appId = process.env.FEISHU_APP_ID?.trim();
const appSecret = process.env.FEISHU_APP_SECRET?.trim();
export const feishuConfigured = Boolean(appId && appSecret);
// A dedicated website uses its own client. Legacy installations can still select the original OAuth client.
const websiteId = process.env.FEISHU_LOGIN_APP_ID?.trim();
const websiteSecret = process.env.FEISHU_LOGIN_APP_SECRET?.trim();
export const dedicatedFeishuLogin = Boolean(websiteId || websiteSecret);
const loginAppId = dedicatedFeishuLogin ? websiteId : appId;
const loginAppSecret = dedicatedFeishuLogin ? websiteSecret : appSecret;
export const feishuLoginConfigured = Boolean(loginAppId && loginAppSecret);
const configuredOrigins = [origin, ...originAliases];
export function feishuCallbackOrigin(current = requestOrigin()) {
  if (feishuLoginOrigins.length) {
    return feishuLoginOrigins.find(value => value.origin === current.origin)
      || feishuLoginOrigins.find(value => value.protocol === current.protocol && value.hostname === current.hostname)
      || feishuLoginOrigins.find(value => value.hostname === current.hostname)
      || feishuLoginOrigins[0];
  }
  if (current.port) {
    const portless = configuredOrigins.find(value => !value.port && value.protocol === current.protocol && value.hostname === current.hostname);
    if (portless) return portless;
  }
  return current;
}
export const feishuCallbackUrl = new URL('/auth/feishu/callback', feishuCallbackOrigin(origin)).href;
const stateName = 'gitpolar_feishu_oauth', attempts = new Map(), appAuthTickets = new Map();
const appChallengePattern = /^[A-Za-z0-9_-]{43,128}$/;
const FEISHU_OAUTH_TIMEOUT_MS = 15000;
let lastAuthFailure = null;

function sanitizeDiagnosticText(value, maxLen = 180) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function recordFeishuAuthFailure(stage, details = {}) {
  const entry = {
    at: now(),
    stage: sanitizeDiagnosticText(stage, 48) || 'unknown',
    ...(details.origin ? { origin: sanitizeDiagnosticText(details.origin, 120) } : {}),
    ...(details.redirectUri ? { redirectUri: sanitizeDiagnosticText(details.redirectUri, 160) } : {}),
    ...(Number.isInteger(details.status) ? { status: details.status } : {}),
    ...(details.code !== undefined && details.code !== null ? { code: sanitizeDiagnosticText(details.code, 48) } : {}),
    ...(details.error ? { error: sanitizeDiagnosticText(details.error, 80) } : {}),
    ...(details.detail ? { detail: sanitizeDiagnosticText(details.detail, 200) } : {}),
  };
  lastAuthFailure = entry;
  const summary = [
    `stage=${entry.stage}`,
    entry.status ? `status=${entry.status}` : '',
    entry.code ? `code=${entry.code}` : '',
    entry.error ? `error=${entry.error}` : '',
    entry.origin ? `origin=${entry.origin}` : '',
    entry.detail ? `detail=${entry.detail}` : '',
  ].filter(Boolean).join(' ');
  console.error(`[feishu-oauth] 飞书网页登录失败: ${summary}`);
}

export function getLastFeishuAuthFailure() {
  return lastAuthFailure ? { ...lastAuthFailure } : null;
}

function callbackOriginCompatible(attemptOrigin, currentOrigin) {
  if (!attemptOrigin || attemptOrigin === currentOrigin.origin) return true;
  try {
    const expected = new URL(attemptOrigin);
    if (expected.host !== currentOrigin.host) return false;
    // LAN hostnames explicitly configured with HTTP (e.g. gitpolar.10-24-4-208.sslip.io)
    // share non-Secure cookies between HTTP and HTTPS; browser HTTPS upgrades on the same
    // portless host should not invalidate the OAuth callback.
    return sharesHttpHostname(currentOrigin) && sharesHttpHostname(expected);
  } catch {
    return false;
  }
}

async function fetchFeishuUserInfo(accessToken) {
  let lastError = null;
  for (let attemptIndex = 0; attemptIndex < 2; attemptIndex += 1) {
    try {
      const response = await fetch('https://open.feishu.cn/open-apis/authen/v1/user_info', {
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + accessToken },
        signal: AbortSignal.timeout(FEISHU_OAUTH_TIMEOUT_MS),
      });
      const payload = await response.json().catch(() => null);
      if (response.status >= 500 && attemptIndex === 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        continue;
      }
      return { response, payload };
    } catch (error) {
      lastError = error;
      if (attemptIndex === 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        continue;
      }
      throw lastError;
    }
  }
  throw lastError || new Error('Failed to fetch Feishu user_info');
}
if (hasSuperAdminPolicy()) {
  runTx(() => {
    db.exec(`UPDATE users SET role='admin' WHERE role<>'admin' AND id IN (SELECT user_id FROM site_administrators);
      UPDATE users SET role=CASE WHEN id IN (SELECT user_id FROM feishu_identities) THEN 'writer' ELSE 'reader' END
      WHERE role='admin' AND id NOT IN (SELECT user_id FROM site_administrators)`);
  });
}
// A verified union_id can carry an account between applications in the same tenant.
function accountSubject(profile) {
  const {tenant_key: tenant, open_id: current} = profile;
  if (!profile.union_id) return current;
  if (typeof profile.union_id !== 'string' || !profile.union_id.trim() || profile.union_id.length > 256) fail(400,'飞书联合身份标识无效。');
  const byUnion = db.prepare('SELECT open_id FROM feishu_login_subjects WHERE tenant_key=? AND union_id=?').get(tenant,profile.union_id);
  const byOpen = db.prepare('SELECT union_id FROM feishu_login_subjects WHERE tenant_key=? AND open_id=?').get(tenant,current);
  const reserved = db.prepare(`SELECT d.union_id FROM personal_workspaces w JOIN feishu_directory_members d
    ON d.user_id=w.user_id AND d.tenant_key=w.tenant_key WHERE w.tenant_key=? AND w.open_id=?`).get(tenant,current);
  if ((reserved && reserved.union_id !== profile.union_id) || (byOpen && byOpen.union_id !== profile.union_id)) fail(409,'此飞书身份已绑定到其他人。');
  if (byUnion && byUnion.open_id !== current) {
    const owner = db.prepare(`SELECT user_id FROM feishu_identities WHERE tenant_key=? AND open_id=?
      UNION SELECT user_id FROM personal_workspaces WHERE tenant_key=? AND open_id=?`).get(tenant,current,tenant,current);
    if (owner) fail(409,'这两个飞书身份已分别绑定不同账号。');
  }
  if (byUnion) return byUnion.open_id;
  const canonical = claimDirectorySubject(tenant,profile.union_id,current);
  db.prepare('INSERT INTO feishu_login_subjects(tenant_key,union_id,open_id) VALUES(?,?,?)').run(tenant,profile.union_id,canonical);
  return canonical;
}
export function hasFeishuIdentity(userId) {
  const account = getAccountAccess(userId);
  return Boolean(account?.feishuBound || (account?.directoryEligible && account.feishuVerified));
}

function returnPath(value) {
  if (!value?.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
  const route = new URL(value, origin);
  if (route.origin !== origin.origin || route.pathname.startsWith('//') || /^\/(?:login|auth)(?:\/|$)/.test(route.pathname)) return null;
  return route.pathname + route.search + route.hash;
}

export function beginFeishu(req,res,params) {
  if (!feishuLoginConfigured) fail(503,'飞书网页登录凭据不完整。');
  const link = params.get('link') === '1', returnTo = returnPath(params.get('returnTo'));
  const app = params.get('app');
  const appChallenge = params.get('appChallenge');
  if (app && app !== 'android') fail(400,'无效的应用登录类型。');
  if (appChallenge && !appChallengePattern.test(appChallenge)) fail(400,'无效的应用登录挑战值。');
  if (app === 'android' && !link && !appChallenge) fail(400,'应用登录缺少挑战值。');
  if (appChallenge && app !== 'android') fail(400,'应用登录挑战值缺少应用类型。');
  const auth = authenticate(req);
  if (link && !auth?.user) fail(401,'请先登录，再绑定飞书账号。');
  const current = requestOrigin(), targetOrigin = feishuCallbackOrigin(current);
  const requestHost = String(req.headers?.host || '').toLowerCase();
  if (current.origin !== targetOrigin.origin && requestHost === current.host) {
    if (link && (current.hostname !== targetOrigin.hostname || (current.protocol !== targetOrigin.protocol && !sharesHttpHostname(current)))) {
      fail(409, `请从 ${targetOrigin.origin} 打开站点后再绑定飞书账号。`);
    }
    const bounce = new URL('/auth/feishu', targetOrigin);
    if (link) bounce.searchParams.set('link', '1');
    if (returnTo) bounce.searchParams.set('returnTo', returnTo);
    if (app === 'android') bounce.searchParams.set('app', 'android');
    if (appChallenge) bounce.searchParams.set('appChallenge', appChallenge);
    res.writeHead(302, {Location: bounce.href}).end();
    return;
  }
  for (const [key,value] of attempts) if (value.expires < Date.now()) attempts.delete(key);
  const state = random(), verifier = random(), redirectUri = new URL('/auth/feishu/callback', targetOrigin).href;
  attempts.set(state,{verifier,redirectUri,origin:targetOrigin.origin,expires:Date.now()+600000,linkUserId:link?auth.user.id:null,returnTo,
    app: app === 'android' && !link ? 'android' : null, appChallenge: app === 'android' && !link ? appChallenge : null});
  const authorize = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize');
  authorize.search = new URLSearchParams({client_id:loginAppId,redirect_uri:redirectUri,response_type:'code',state,
    code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
  authorize.searchParams.set('prompt','consent');
  res.writeHead(302,{'Set-Cookie':setCookie(stateName,state,600),Location:authorize.href}).end();
}

function appReturnHtml(link, error = '') {
  const escape = value => String(value).replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]));
  const deepLink = error ? `gitpolar://auth/callback?error=${encodeURIComponent(error)}` : link;
  const intentLink = error ? `intent://auth/callback?error=${encodeURIComponent(error)}#Intent;scheme=gitpolar;package=cn.polarbearplan.gitpolar;end` : `intent://auth/callback?ticket=${encodeURIComponent(link.split('ticket=')[1] || '')}#Intent;scheme=gitpolar;package=cn.polarbearplan.gitpolar;end`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>返回 Gitpolar</title><link rel="stylesheet" href="/login/app-return.css"></head><body><main class="card" data-deep-link="${escape(deepLink)}" data-intent-link="${escape(intentLink)}"><div class="mark">✦</div><h1>${error ? '飞书授权未完成' : '飞书授权已完成'}</h1><p>${error ? '请返回 Gitpolar 查看登录状态并重试。' : '正在返回 Gitpolar 完成登录…'}</p><a class="primary" href="${escape(deepLink)}">返回 Gitpolar App 完成登录</a><a class="secondary" href="${escape(intentLink)}">备用返回方式</a></main><script src="/login/app-return.js" defer></script></body></html>`;
}

function returnToApp(res, link, error = '') {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader('Referrer-Policy','no-referrer');
  const body = appReturnHtml(link, error);
  res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Content-Length':Buffer.byteLength(body)}).end(body);
}

function clearExpiredAppTickets() {
  const nowMs = Date.now();
  for (const [ticket, record] of appAuthTickets) if (record.expires < nowMs) appAuthTickets.delete(ticket);
}

function appFailure(attempt, result, res) {
  if (!attempt?.appChallenge) return false;
  returnToApp(res, '', result);
  return true;
}

export async function exchangeFeishuAppTicket(req, res, params) {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  clearExpiredAppTickets();
  const ticket = params.get('ticket'), verifier = params.get('verifier');
  const record = ticket ? appAuthTickets.get(ticket) : null;
  if (ticket) appAuthTickets.delete(ticket);
  let valid = Boolean(record && record.expires >= Date.now() && typeof verifier === 'string' && verifier.length <= 128);
  if (valid) {
    try {
      const expected = Buffer.from(record.appChallenge);
      const actual = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
      valid = actual.length === expected.length && timingSafeEqual(actual, expected);
    } catch { valid = false; }
  }
  if (!valid) return res.writeHead(302, {Location:'/login/?auth=failed'}).end();
  const user = getUser(record.userId);
  if (!user) return res.writeHead(302, {Location:'/login/?auth=failed'}).end();
  newSession(res,user,'feishu');
  res.writeHead(302,{Location:record.destination}).end();
}

function feishuDisplayName(profile) {
  return typeof profile.name === 'string' ? profile.name.trim().slice(0, 100) : '';
}

function refreshFeishuName(userId, name) {
  if (name) db.prepare('UPDATE users SET display_name=? WHERE id=? AND display_name<>?').run(name, userId, name);
}

// Browser OAuth and CLI device authorization enter the same stable identity and role policy.
export function getOrCreateFeishuUser(profile,{bootstrapAdminIds=[]}={}) {
  if(typeof profile?.open_id!=='string'||!profile.open_id||typeof profile.tenant_key!=='string'||!profile.tenant_key) fail(400,'已验证的飞书身份信息无效。');
  const policy = feishuPolicy(), tenant = profile.tenant_key;
  return runTx(() => {
    const openId = accountSubject(profile);
    const workspace=db.prepare('SELECT user_id FROM personal_workspaces WHERE open_id=? AND tenant_key=?').get(openId,tenant);
    const identity=db.prepare('SELECT user_id FROM feishu_identities WHERE open_id=? AND tenant_key=?').get(openId,tenant);
    if (workspace && identity && workspace.user_id !== identity.user_id) fail(409,'这两个飞书身份已分别绑定不同账号。');
    let userId=identity?.user_id ?? workspace?.user_id;
    const account = userId && getAccountAccess(userId);
    const managed = hasSuperAdminPolicy();
    const designated = managed ? Boolean(account?.user.superAdmin) : policy.admins.includes(openId) || policy.admins.includes(profile.open_id);
    const adminExists=Boolean(db.prepare("SELECT 1 FROM users u JOIN feishu_identities f ON f.user_id=u.id WHERE u.role='admin' LIMIT 1").get());
    const bootstrap=!managed && !policy.explicit && !adminExists && bootstrapAdminIds.includes(openId);
    const trusted = db.prepare('SELECT 1 FROM feishu_trusted_tenants WHERE tenant_key=?').get(tenant);
    const admitted = identity || (!managed && designated) || bootstrap || policy.admits(tenant,trusted,openId,profile.open_id);
    const teamMember = Boolean(admitted && (!account?.directoryRemoved || (identity && account?.user.role === 'admin') || (!managed && designated)));
    if (!teamMember && !designated && !personalWorkspacesEnabled) fail(403,'此飞书身份没有加入该工作区的权限。');
    // Preserve the login policy of tenants without a directory. With a roster, even an admitted
    // login not yet matched to an entry starts at reader; it can qualify when the directory arrives.
    const hasDirectory = db.prepare('SELECT 1 FROM feishu_directory_members WHERE tenant_key=? LIMIT 1').get(tenant);
    const role = designated || bootstrap ? 'admin' : teamMember && !hasDirectory ? 'writer' : 'reader';
    const name = feishuDisplayName(profile);
    if(!userId) {
      const username='fs-'+createHash('sha256').update(openId).digest('hex').slice(0,20);
      const result=db.prepare('INSERT INTO users(username,display_name,role,created_at) VALUES(?,?,?,?)').run(username,name || '飞书用户',role,now());
      userId=Number(result.lastInsertRowid);
    } else {
      refreshFeishuName(userId, name);
      if (designated || bootstrap || (teamMember && !identity && role === 'writer' && account.user.role === 'reader' && !account.explicitReadOnly)) {
        db.prepare('UPDATE users SET role=? WHERE id=?').run(role,userId);
      }
    }
    // 个人工作台的归属与团队成员资格独立，获准入队后继续使用原工作台。
    if (teamMember && !identity) {
      // A new team binding must not make a provisioned reader look like a legacy administrator-imposed restriction.
      db.prepare('UPDATE users SET feishu_read_only=COALESCE(feishu_read_only,0) WHERE id=?').run(userId);
      db.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run(openId,tenant,userId,now());
    }
    if(personalWorkspacesEnabled && !workspace) db.prepare('INSERT INTO personal_workspaces(user_id,open_id,tenant_key,created_at) VALUES(?,?,?,?)').run(userId,openId,profile.tenant_key,now());
    markDirectoryLogin(userId);
    if(bootstrap)db.prepare('INSERT OR IGNORE INTO feishu_trusted_tenants(tenant_key,created_by,created_at) VALUES(?,?,?)').run(profile.tenant_key,userId,now());
    return getUser(userId);
  });
}

export async function finishFeishu(req,res,params) {
  const state = params.get('state');
  const stateMatchedCookie = Boolean(state && cookies(req,stateName).includes(state));
  const attempt = stateMatchedCookie && attempts.get(state);
  const currentOrigin = requestOrigin();
  const redirect = result => {
    if (appFailure(attempt, result, res)) return;
    const location = attempt?.returnTo ? '/login/?' + new URLSearchParams({auth:result,returnTo:attempt.returnTo}) : '/?auth=' + result;
    res.writeHead(302,{Location:location}).end();
  };
  if (!attempt) {
    recordFeishuAuthFailure(stateMatchedCookie ? 'state-missing' : 'cookie-mismatch', {
      origin: currentOrigin.origin,
      detail: !state ? 'callback 缺少 state 参数' : stateMatchedCookie ? '服务端未找到对应登录流程（可能已过期、已使用或服务刚重启）' : '浏览器未携带匹配的 OAuth state Cookie',
    });
    return redirect('failed');
  }
  if (attempt.expires < Date.now()) {
    attempts.delete(state);
    res.setHeader('Set-Cookie',setCookie(stateName,'',0));
    recordFeishuAuthFailure('expired', { origin: currentOrigin.origin, detail: '登录授权流程已超过 10 分钟有效期' });
    return redirect('failed');
  }
  const callbackHost = String(req.headers?.host || '').toLowerCase();
  if (callbackHost && callbackHost === currentOrigin.host && !callbackOriginCompatible(attempt.origin, currentOrigin)) {
    recordFeishuAuthFailure('origin-mismatch', {
      origin: currentOrigin.origin,
      redirectUri: attempt.redirectUri,
      detail: `回调来源 ${currentOrigin.origin} 与发起登录来源 ${attempt.origin} 不一致`,
    });
    return redirect('failed');
  }
  attempts.delete(state);
  res.setHeader('Set-Cookie',setCookie(stateName,'',0));
  if (params.has('error')) return redirect('cancelled');
  try {
    if (!params.get('code')) {
      recordFeishuAuthFailure('missing-code', { origin: currentOrigin.origin, redirectUri: attempt.redirectUri, detail: '飞书回调未携带 code 参数' });
      return redirect('failed');
    }
    const redirectUri = attempt.redirectUri || new URL('/auth/feishu/callback',feishuCallbackOrigin()).href;
    const exchange = await fetch('https://open.feishu.cn/open-apis/authen/v2/oauth/token',{
      method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(FEISHU_OAUTH_TIMEOUT_MS),
      body:JSON.stringify({grant_type:'authorization_code',client_id:loginAppId,client_secret:loginAppSecret,code:params.get('code'),redirect_uri:redirectUri,code_verifier:attempt.verifier})
    });
    const token = await exchange.json().catch(() => null);
    if (!exchange.ok || !token?.access_token) {
      recordFeishuAuthFailure('token-exchange', {
        origin: currentOrigin.origin,
        redirectUri,
        status: exchange.status,
        code: token?.code,
        error: token?.error,
        detail: token?.error_description || token?.msg || '飞书授权码换取用户令牌失败',
      });
      return redirect('failed');
    }
    const { response: profileResponse, payload: profileResult } = await fetchFeishuUserInfo(token.access_token);
    const profile = profileResult?.data;
    if (!profileResponse.ok || profileResult?.code !== 0 || typeof profile?.open_id !== 'string' || !profile.open_id || typeof profile.tenant_key !== 'string' || !profile.tenant_key) {
      recordFeishuAuthFailure('user-info', {
        origin: currentOrigin.origin,
        redirectUri,
        status: profileResponse.status,
        code: profileResult?.code,
        detail: profileResult?.msg || '读取飞书用户基本信息失败',
      });
      return redirect('failed');
    }
    let user;
    if (attempt.linkUserId) {
      const current = authenticate(req)?.user;
      if (current?.id !== attempt.linkUserId) {
        recordFeishuAuthFailure('link-session-mismatch', { origin: currentOrigin.origin, detail: '绑定飞书账号时当前登录会话已失效或变更' });
        return redirect('failed');
      }
      try {
        runTx(() => {
          const openId = accountSubject(profile);
          const identity = db.prepare('SELECT user_id FROM feishu_identities WHERE open_id=? AND tenant_key=?').get(openId,profile.tenant_key);
          const existing = db.prepare('SELECT open_id,tenant_key FROM feishu_identities WHERE user_id=?').get(current.id);
          const otherWorkspace = db.prepare(`SELECT 1 FROM personal_workspaces WHERE
            (user_id=? AND (open_id<>? OR tenant_key<>?)) OR (open_id=? AND tenant_key=? AND user_id<>?)`).get(current.id,openId,profile.tenant_key,openId,profile.tenant_key,current.id);
          if (otherWorkspace || (identity && identity.user_id !== current.id) || (existing && (existing.open_id !== openId || existing.tenant_key !== profile.tenant_key))) fail(409,'此飞书身份已绑定。');
          if (!identity) db.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run(openId,profile.tenant_key,current.id,now());
          markDirectoryLogin(current.id);
          refreshFeishuName(current.id, feishuDisplayName(profile));
        });
      } catch(error) {
        if(error.status===409) return redirect('identity-conflict');
        throw error;
      }
      user = getUser(current.id);
    } else {
      try { user=getOrCreateFeishuUser(profile); }
      catch(error) {
        if(error.status===403) return redirect('not-allowed');
        if(error.status===409) return redirect('identity-conflict');
        throw error;
      }
    }
    lastAuthFailure = null;
    res.setHeader('Set-Cookie',setCookie(stateName,'',0));
    const landing = personalWorkspacesEnabled ? '/#/workbench' : '/procurement/';
    const destination = attempt.returnTo;
    const enteringHome = !destination || (personalWorkspacesEnabled && ['/', '/#/'].includes(destination));
    const personalRoute = destination && (/^\/(?:procurement|warehouse|issues|tasks|exams|homework|dev-issues|links|notifications)\/(?:[?#]|$)/.test(destination) || /^\/#\/(?:files|workbench)(?:[/?]|$)/.test(destination));
    const finalDestination = enteringHome || (user.personalOnly && !personalRoute) ? landing : destination;
    if (attempt.appChallenge) {
      clearExpiredAppTickets();
      const ticket = randomBytes(32).toString('base64url');
      appAuthTickets.set(ticket,{userId:user.id,appChallenge:attempt.appChallenge,destination:finalDestination,expires:Date.now()+120000});
      returnToApp(res,`gitpolar://auth/callback?ticket=${encodeURIComponent(ticket)}`);
    } else {
      newSession(res,user,'feishu');
      res.setHeader('Set-Cookie',[res.getHeader('Set-Cookie'),setCookie(stateName,'',0)]);
      res.writeHead(302,{Location:finalDestination}).end();
    }
  } catch (error) {
    recordFeishuAuthFailure('exception', {
      origin: currentOrigin.origin,
      redirectUri: attempt.redirectUri,
      code: error?.cause?.code || error?.code,
      error: error?.name || 'Error',
      detail: error?.message || '飞书登录异常',
    });
    return redirect('failed');
  }
}
const tenantCredentials = new Map(), tokenRequests = new Map();
export async function feishuTenantToken(useWebsite = false) {
  const id = useWebsite ? loginAppId : appId, secret = useWebsite ? loginAppSecret : appSecret;
  if (!id || !secret) fail(503,'尚未配置飞书应用凭据。');
  const cached = tenantCredentials.get(id);
  if (cached && cached.expires > Date.now()+60000) return cached.token;
  if (!tokenRequests.has(id)) tokenRequests.set(id,(async()=>{
    const response = await fetch('https://accounts.feishu.cn/oauth/v3/token',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/json'},
      body:JSON.stringify({grant_type:'client_credentials',client_id:id,client_secret:secret})
    });
    const value = await response.json();
    if (!response.ok || typeof value.access_token !== 'string' || !Number.isFinite(value.expires_in) || value.expires_in<=0) fail(502,'飞书应用认证失败，请检查 NAS 上的应用凭据。');
    tenantCredentials.set(id,{token:value.access_token,expires:Date.now()+value.expires_in*1000});
    return value.access_token;
  })().finally(()=>tokenRequests.delete(id)));
  return tokenRequests.get(id);
}
export async function feishuRequest(path,method='GET',data,resource='仓储') {
  const token = await feishuTenantToken(resource === '人员表' || resource === '通讯录');
  const response = await fetch('https://open.feishu.cn/open-apis/'+path,{
    method,redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    ...(data === undefined ? {} : {body:JSON.stringify(data)})
  });
  const value = await response.json();
  if (!response.ok || value.code !== 0) fail(502,'飞书'+resource+'请求失败（错误码 '+(value.code ?? response.status)+'）。请检查应用权限和字段映射。');
  return value.data;
}
