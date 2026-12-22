import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { serveStatic } from './backend/static-assets.mjs';
import { loadEnvFile } from 'node:process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
const envFile=fileURLToPath(new URL('./.env',import.meta.url));
if(existsSync(envFile))loadEnvFile(envFile);
const {origin,originAliases,host,port,namespace,githubConfigured,authProvider}=await import('./backend/config.mjs');
const {withRequestOrigin}=await import('./backend/request-origin.mjs');
const {repository,db}=await import('./backend/store.mjs');
const {HttpError,requireAuth,json}=await import('./backend/auth.mjs');
const {git,smartHttp,installHook,namePattern,requireRepositoryWrite,ZERO}=await import('./backend/git.mjs');
const {lfs}=await import('./backend/lfs.mjs');
const {api}=await import('./backend/api.mjs');
const {startCI,autoRun,needsPushEvents}=await import('./backend/ci.mjs');
const {branches}=await import('./backend/git.mjs');
const {beginOAuth,finishOAuth}=await import('./backend/oauth.mjs');
const {beginFeishu,finishFeishu,exchangeFeishuAppTicket}=await import('./backend/feishu.mjs');
const {startWarehouseSync}=await import('./backend/feishu-warehouse.mjs');
const {startCainiaoAutoSync,startProcurementTrashCleanup}=await import('./backend/procurement.mjs');
const {startProcurementNotifications}=await import('./backend/procurement-notify.mjs');
const {startHomeworkNotifications}=await import('./backend/homework-notify.mjs');
const {closeNotificationStreams,notifyRepoChange}=await import('./backend/notifications.mjs');
const {shutdownFeishuCli}=await import('./backend/feishu-cli.mjs');
const {handleAppReleaseRequest}=await import('./backend/app-releases.mjs');
const {handleProcurementMcp}=await import('./backend/procurement-mcp.mjs');
const {handleAppSyncMcp}=await import('./backend/app-sync.mjs');
const {handleUserMcp}=await import('./backend/user-mcp.mjs');
const runtimeStartedAt = new Date().toISOString();
const applicationVersion = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8')).version;
async function runtimeFingerprint() {
  const modules = (await readdir(new URL('./backend/', import.meta.url))).filter(name => name.endsWith('.mjs')).sort();
  const uiDir = fileURLToPath(new URL('./ui/', import.meta.url));
  const uiFiles = existsSync(uiDir)
    ? (await readdir(uiDir)).filter(name => /\.(?:js|css|json)$/.test(name)).sort().map(name => 'ui/' + name)
    : [];
  const digest = createHash('sha256');
  for (const name of ['server.mjs', 'package.json', ...modules.map(name => 'backend/' + name)]) {
    digest.update(name).update('\0').update(await readFile(new URL(name, import.meta.url)));
  }
  for (const name of ['index.html', 'app.js', 'styles.css', 'config/app-sync-backlog.json', ...uiFiles]) {
    const abs = fileURLToPath(new URL(name, import.meta.url));
    if (existsSync(abs)) {
      digest.update(name).update('\0').update(await readFile(abs));
    }
  }
  return digest.digest('hex').slice(0, 16);
}
const runtimeBuild = await runtimeFingerprint();
const events=new EventEmitter();events.setMaxListeners(1000);
const changed=name=>events.emit('repository',name);
const assets=new Map([
  ...['/office','/office/','/office/index.html'].map(path=>[path,['public/office/index.html','text/html; charset=utf-8']]),
  ...['page.js','slides.js','word.js','word.css','shell.css','NOTICES.txt'].map(file=>['/office/'+file,['public/office/'+file,file.endsWith('.js')?'text/javascript; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':'text/plain; charset=utf-8']]),
  ...['serial','links','warehouse','issues','tasks','exams','homework','dev-issues','collab-docs','notifications'].flatMap(page=>['/'+page,'/'+page+'/','/'+page+'/index.html'].map(path=>[path,[page+'/index.html','text/html; charset=utf-8']])),
  ...['serial/bootstrap.js','serial/app.js','links/app.js','warehouse/app.js','issues/app.js','tasks/app.js','exams/app.js','homework/app.js','dev-issues/app.js','collab-docs/app.js','notifications/app.js'].map(file=>['/'+file,[file,'text/javascript; charset=utf-8']]),
  ['/issues/styles.css',['issues/styles.css','text/css; charset=utf-8']],
  ['/tasks/styles.css',['tasks/styles.css','text/css; charset=utf-8']],
  ['/exams/styles.css',['exams/styles.css','text/css; charset=utf-8']],
  ['/homework/styles.css',['homework/styles.css','text/css; charset=utf-8']],
  ['/dev-issues/styles.css',['dev-issues/styles.css','text/css; charset=utf-8']],
  ['/collab-docs/styles.css',['collab-docs/styles.css','text/css; charset=utf-8']],
  ['/exams/scaffold.js',['backend/exam-scaffold.mjs','text/javascript; charset=utf-8']],
  ...['editor.js','editor-worker.js','editor.css'].map(file=>['/exams/'+file,['public/exams/'+file,file.endsWith('.css')?'text/css; charset=utf-8':'text/javascript; charset=utf-8']]),
  ['/notifications/styles.css',['notifications/styles.css','text/css; charset=utf-8']],
  ['/serial/styles.css',['serial/styles.css','text/css; charset=utf-8']],
  ['/serial/offline.html',['serial/offline.html','text/html; charset=utf-8']],
  ['/serial/LICENSE',['serial/LICENSE','text/plain; charset=utf-8']],
  ['/warehouse/styles.css',['warehouse/styles.css','text/css; charset=utf-8']],
  ['/ui/tools.css',['ui/tools.css','text/css; charset=utf-8']],
  ['/ui/navigation.js',['ui/navigation.js','text/javascript; charset=utf-8']],
  ...['/firmware','/firmware/','/firmware/index.html'].map(path=>[path,['firmware/index.html','text/html; charset=utf-8']]),
  ...['app.js','station.js','styles.css'].map(file=>['/firmware/'+file,['firmware/'+file,file.endsWith('.css')?'text/css; charset=utf-8':'text/javascript; charset=utf-8']]),
  ...['editor.js','editor-worker.js','editor.css','station.zip','LICENSE','ThirdPartyNotices.txt'].map(file=>['/firmware/'+file,['public/firmware/'+file,file.endsWith('.js')?'text/javascript; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':file.endsWith('.zip')?'application/zip':'text/plain; charset=utf-8']]),
  ...['appearance.js','labels.js','icons.js','shell.js','guide.js','motion.js','motion.css','github-app.js','repository-uploads.js','collaboration.js','collaboration.css','github.css','step-dimensions.js','workspace-manifest.json'].map(file=>['/ui/'+file,['ui/'+file,file.endsWith('.css')?'text/css; charset=utf-8':file.endsWith('.json')?'application/json; charset=utf-8':'text/javascript; charset=utf-8']]),
  ['/albums',['albums/index.html','text/html; charset=utf-8']],['/albums/',['albums/index.html','text/html; charset=utf-8']],
  ...['ui.js','ai.js','pulls.js','upload-queue.js','vendor/serpent-selection.js'].map(file=>['/albums/'+file,['albums/'+file,'text/javascript; charset=utf-8']]),
  ['/albums/vendor/serpent-layout.js',['albums/vendor/serpent-layout.js','text/javascript; charset=utf-8']],
  ['/albums/ai.css',['albums/ai.css','text/css; charset=utf-8']],['/albums/app.js',['albums/app.js','text/javascript; charset=utf-8']],['/albums/styles.css',['albums/styles.css','text/css; charset=utf-8']],
  ['/login',['login/index.html','text/html; charset=utf-8']],['/login/',['login/index.html','text/html; charset=utf-8']],
  ['/login/app.js',['login/app.js','text/javascript; charset=utf-8']],['/login/styles.css',['login/styles.css','text/css; charset=utf-8']],
  ['/login/app-return.js',['login/app-return.js','text/javascript; charset=utf-8']],['/login/app-return.css',['login/app-return.css','text/css; charset=utf-8']],
  ['/login/feishu-mark.png',['login/feishu-mark.png','image/png']],
  ['/login/feishu-illustration.webp',['login/feishu-illustration.webp','image/webp']],
  ...['/app','/app/','/app/index.html'].map(path=>[path,['app/index.html','text/html; charset=utf-8']]),
  ['/app/styles.css',['app/styles.css','text/css; charset=utf-8']],['/app/app.js',['app/app.js','text/javascript; charset=utf-8']],
  ['/procurement',['procurement/index.html','text/html; charset=utf-8']],['/procurement/',['procurement/index.html','text/html; charset=utf-8']],
  ['/procurement/index.html',['procurement/index.html','text/html; charset=utf-8']],['/procurement/app.js',['procurement/app.js','text/javascript; charset=utf-8']],
  ['/procurement/categories.js',['backend/procurement-categories.mjs','text/javascript; charset=utf-8']],
  ['/procurement/disciplines.js',['procurement/disciplines.js','text/javascript; charset=utf-8']],
  ['/procurement/screw-grade.js',['procurement/screw-grade.js','text/javascript; charset=utf-8']],
  ['/procurement/quanzhou-dfm.js',['procurement/quanzhou-dfm.js','text/javascript; charset=utf-8']],
  ['/procurement/images.js',['procurement/images.js','text/javascript; charset=utf-8']],
  ['/procurement/progress.js',['procurement/progress.js','text/javascript; charset=utf-8']],
  ['/procurement/logistics.js',['procurement/logistics.js','text/javascript; charset=utf-8']],
  ['/procurement/flow-board.js',['procurement/flow-board.js','text/javascript; charset=utf-8']],
  ['/procurement/quotes.js',['procurement/quotes.js','text/javascript; charset=utf-8']],
  ['/procurement/quote-result.js',['backend/procurement-quote-result.mjs','text/javascript; charset=utf-8']],
  ['/procurement/workbench.js',['procurement/workbench.js','text/javascript; charset=utf-8']],
  ['/procurement/leader-editor.js',['procurement/leader-editor.js','text/javascript; charset=utf-8']],
  ['/procurement/navigation.js',['procurement/navigation.js','text/javascript; charset=utf-8']],
  ['/procurement/navigation.css',['procurement/navigation.css','text/css; charset=utf-8']],
  ['/procurement/icons.svg',['procurement/icons.svg','image/svg+xml']],
  ['/procurement/styles.css',['procurement/styles.css','text/css; charset=utf-8']],['/procurement-viewer.js',['public/procurement-viewer.js','text/javascript; charset=utf-8']],
  ['/admin',['admin/index.html','text/html; charset=utf-8']],['/admin/',['admin/index.html','text/html; charset=utf-8']],
  ['/admin/index.html',['admin/index.html','text/html; charset=utf-8']],
  ['/admin/admin.js',['admin/admin.js','text/javascript; charset=utf-8']],['/admin/admin.css',['admin/admin.css','text/css; charset=utf-8']],
  ['/', ['index.html','text/html; charset=utf-8']],['/index.html',['index.html','text/html; charset=utf-8']],
  ['/cad-engine.js',['public/cad-engine.js','text/javascript; charset=utf-8']],
  ['/viewer.js',['public/viewer.js','text/javascript; charset=utf-8']],['/cad-worker.js',['public/cad-worker.js','text/javascript; charset=utf-8']],
  ['/cad-vendor/occt-import-js.js',['public/cad-vendor/occt-import-js.js','text/javascript; charset=utf-8']],['/cad-vendor/occt-import-js.wasm',['public/cad-vendor/occt-import-js.wasm','application/wasm']],
  ['/cad-vendor/LICENSE.occt-import-js.txt',['public/cad-vendor/LICENSE.occt-import-js.txt','text/plain; charset=utf-8']],['/LICENSE.three.txt',['public/LICENSE.three.txt','text/plain; charset=utf-8']],
  ['/tools/Export-SolidWorksPreview.ps1',['tools/Export-SolidWorksPreview.ps1','text/plain; charset=utf-8']],
  ['/tools/Export-SolidWorksProject.ps1',['tools/Export-SolidWorksProject.ps1','text/plain; charset=utf-8']],
  ['/styles.css',['styles.css','text/css; charset=utf-8']],['/demo.js',['demo.js','text/javascript; charset=utf-8']],
  ['/app.js',['app.js','text/javascript; charset=utf-8']],['/live.js',['live.js','text/javascript; charset=utf-8']],
  ['/assets/gitpolar-logo.png',['assets/gitpolar-logo.png','image/png']],['/assets/favicon.png',['assets/favicon.png','image/png']],
  ['/assets/fonts/MonaSansVF.woff2',['assets/fonts/MonaSansVF.woff2','font/woff2']],
  ['/assets/fonts/MonaSans-OFL.txt',['assets/fonts/MonaSans-OFL.txt','text/plain; charset=utf-8']],
]);
async function handle(req,res) {
  res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  const rawReqUrl = String(req.url || '/');
  if (!rawReqUrl.startsWith('/') || /^\/[\/\\]/.test(rawReqUrl) && /\\/.test(rawReqUrl.split('?')[0])) {
    throw new HttpError(400, '请求地址无效。');
  }
  const safeReqUrl = rawReqUrl.replace(/^\/{2,}/, '/');
  let url;
  try {
    url = new URL(safeReqUrl, origin);
  } catch {
    throw new HttpError(400, '请求地址无效。');
  }
  if (url.origin !== origin.origin) throw new HttpError(400, '请求地址无效。');
  const collapsedPathname = url.pathname.replace(/\/{2,}/g, '/');
  if ((req.method === 'GET' || req.method === 'HEAD') && (rawReqUrl !== safeReqUrl || collapsedPathname !== url.pathname)) {
    res.writeHead(308, { Location: collapsedPathname + url.search }).end();
    return;
  }
  let path;
  try {
    path = decodeURIComponent(collapsedPathname);
  } catch {
    throw new HttpError(400, '请求路径编码无效。');
  }
  if(['/office','/office/','/office/index.html'].includes(path)) res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' blob: data:; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if(['/exams','/exams/','/exams/index.html','/firmware','/firmware/','/firmware/index.html'].includes(path)) res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if(['/homework','/homework/','/homework/index.html'].includes(path)) res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if(['/dev-issues','/dev-issues/','/dev-issues/index.html','/collab-docs','/collab-docs/','/collab-docs/index.html'].includes(path)) res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if(['/serial','/serial/','/serial/index.html'].includes(path)) res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self' https:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if(path==='/api/health'&&(req.method==='GET'||req.method==='OPTIONS')){
    const reqOrigin=req.headers.origin;
    if(reqOrigin&&[origin,...originAliases].some(entry=>entry.origin===reqOrigin)){
      res.setHeader('Access-Control-Allow-Origin',reqOrigin);
      res.setHeader('Vary','Origin');
    }
    if(req.method==='OPTIONS'){res.writeHead(204).end();return;}
  }
  if(path==='/serial/offline.html') res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if(path==='/serial/gitpolar-lan-ca.crt'&&(req.method==='GET'||req.method==='HEAD')){
    const caPath=process.env.LAN_CA_CERT_FILE||'/etc/gitpolar/tls/gitpolar-lan-ca.crt';
    if(!existsSync(caPath))throw new HttpError(404,'未配置内网根证书。');
    const cert=await readFile(caPath);
    res.writeHead(200,{'Content-Type':'application/x-x509-ca-cert','Content-Length':cert.byteLength,'Content-Disposition':'attachment; filename="gitpolar-lan-ca.crt"'});
    res.end(req.method==='HEAD'?undefined:cert);
    return;
  }
  if((path==='/serial/install-lan-ca.cmd'||path==='/serial/install-lan-ca.ps1')&&(req.method==='GET'||req.method==='HEAD')){
    const caPath=process.env.LAN_CA_CERT_FILE||'/etc/gitpolar/tls/gitpolar-lan-ca.crt';
    if(!existsSync(caPath))throw new HttpError(404,'未配置内网根证书。');
    const certBytes=await readFile(caPath);
    const certB64=certBytes.toString('base64');
    const certSha256=createHash('sha256').update(certBytes).digest('hex').toUpperCase();
    if(path==='/serial/install-lan-ca.ps1'){
      const psScript=[
        '$ErrorActionPreference = "Stop"',
        `$b = [Convert]::FromBase64String('${certB64}')`,
        '$s = [Security.Cryptography.SHA256]::Create()',
        '$h = [BitConverter]::ToString($s.ComputeHash($b)).Replace("-", "")',
        `if ($h -ne '${certSha256}') { throw "根证书完整性校验失败" }`,
        '$certFile = Join-Path $env:TEMP "standrobot-serial-lan-ca.crt"',
        '[IO.File]::WriteAllBytes($certFile, $b)',
        'try {',
        '  Write-Host "正在安装 standrobot串口 内网根证书，请在弹出的 Windows 窗口点击【是(Y)】..." -ForegroundColor Cyan',
        '  & certutil.exe -user -addstore Root $certFile',
        '  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
        '  Write-Host "安装成功！浏览器页面将自动切入 HTTPS 打开串口。" -ForegroundColor Green',
        '  Start-Sleep -Seconds 2',
        '} finally {',
        '  Remove-Item $certFile -Force -ErrorAction SilentlyContinue',
        '}',
        ''
      ].join('\r\n');
      const psBuf=Buffer.from(psScript,'utf8');
      res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Content-Length':psBuf.byteLength});
      res.end(req.method==='HEAD'?undefined:psBuf);
      return;
    }
    const script=[
      '@echo off',
      'chcp 65001 >nul',
      'setlocal',
      'title 安装 standrobot串口 内网专用根证书',
      'set "CERT=%TEMP%\\standrobot-serial-lan-ca.crt"',
      `powershell -NoProfile -Command "$b=[Convert]::FromBase64String('${certB64}');$s=[Security.Cryptography.SHA256]::Create();$h=[BitConverter]::ToString($s.ComputeHash($b)).Replace('-','');if($h -ne '${certSha256}'){exit 2};[IO.File]::WriteAllBytes($env:CERT,$b)"`,
      'if errorlevel 1 (',
      '  echo [错误] 根证书完整性校验失败或无法写入临时文件。',
      '  pause',
      '  exit /b 1',
      ')',
      'echo ========================================================',
      'echo   standrobot串口 · 首次使用自动安装内网根证书',
      'echo   请在弹出的 Windows 安全性警告窗口点击【是(Y)】',
      'echo ========================================================',
      'certutil -user -addstore Root "%CERT%"',
      'set "RC=%ERRORLEVEL%"',
      'del /q "%CERT%" >nul 2>nul',
      'if not "%RC%"=="0" (',
      '  echo.',
      '  echo [提示] 根证书未完成导入，可重新运行本程序并在弹窗点击【是(Y)】。',
      '  pause',
      '  exit /b 1',
      ')',
      'echo.',
      'echo [完成] 证书安装成功！浏览器中的 standrobot串口 页面将自动切换至 HTTPS。',
      'timeout /t 2 >nul',
      ''
    ].join('\r\n');
    const buf=Buffer.from(script,'utf8');
    res.writeHead(200,{
      'Content-Type':'application/octet-stream',
      'Content-Length':buf.byteLength,
      'Content-Disposition':"attachment; filename=\"install-standrobot-cert.cmd\"; filename*=UTF-8''%E5%AE%89%E8%A3%85standrobot%E4%B8%B2%E5%8F%A3%E8%AF%81%E4%B9%A6.cmd"
    });
    res.end(req.method==='HEAD'?undefined:buf);
    return;
  }
  // Emscripten's binding glue uses Function; its policy is scoped to the CAD worker.
  if(['/procurement','/procurement/','/procurement/index.html'].includes(path))res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if(['/albums','/albums/','/warehouse','/warehouse/','/warehouse/index.html'].includes(path))res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if(['/notifications','/notifications/','/notifications/index.html'].includes(path))res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if(['/app','/app/','/app/index.html'].includes(path))res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if(path==='/cad-worker.js')res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'unsafe-eval'; connect-src 'self'");
  if(path==='/api/runtime'&&req.method==='GET')return json(res,{
    service:'gitpolar',version:applicationVersion,build:runtimeBuild,startedAt:runtimeStartedAt,
    updateAvailable:await runtimeFingerprint()!==runtimeBuild
  });
  if(path.startsWith('/api/app/android/')) {
    const handled=await handleAppReleaseRequest(req,res,path,runtimeBuild);
    if(handled)return;
  }
  if(path==='/mcp'||path==='/mcp/')return handleUserMcp(req,res,{api,changed,events});
  if(path==='/mcp/procurement')return handleProcurementMcp(req,res);
  if(path==='/mcp/dev-sync')return handleAppSyncMcp(req,res);
  if(path.startsWith('/api/'))return api(req,res,path,url.searchParams,changed,events);
  if(path==='/auth/logout'&&req.method==='POST')return api(req,res,'/api/logout',url.searchParams,changed,events);
  if(path==='/auth/feishu'&&req.method==='GET')return beginFeishu(req,res,url.searchParams);
  if(path==='/auth/feishu/callback'&&req.method==='GET')return finishFeishu(req,res,url.searchParams);
  if(path==='/auth/app-exchange'&&req.method==='GET')return exchangeFeishuAppTicket(req,res,url.searchParams);
  if(authProvider==='feishu'&&path.startsWith('/auth/github'))throw new HttpError(403,'当前仅支持飞书登录。');
  if(githubConfigured&&path==='/auth/github'&&req.method==='GET')return beginOAuth(res);
  if(githubConfigured&&path==='/auth/github/callback'&&req.method==='GET')return finishOAuth(req,res,url.searchParams);
  const match=path.match(/^\/([a-z0-9][a-z0-9_-]{0,47})\/([^/]+)\.git(\/.*)$/);
  if(match && match[1]===namespace && namePattern.test(match[2])) {
    const repo=repository(match[2]);if(!repo)throw new HttpError(404,'找不到该仓库。');
    if(match[3].startsWith('/info/lfs/'))return lfs(req,res,repo,match[3].slice('/info/lfs'.length),url.searchParams,changed);
    const write=match[3]==='/git-receive-pack'||url.searchParams.get('service')==='git-receive-pack';
    const user=requireAuth(req,res,false,false,true);
    if(write)requireRepositoryWrite(repo,user);
    if(!['/info/refs','/git-upload-pack','/git-receive-pack','/HEAD'].includes(match[3]))throw new HttpError(404,'不支持此 Git 接口。');
    const isPushPost = write && req.method === 'POST';
    const runCi = Boolean(isPushPost && needsPushEvents(repo));
    return smartHttp(req,res,repo,user,path,url.searchParams.toString(),(name, pushedRefs)=>{
      changed(name);
      if(isPushPost && Array.isArray(pushedRefs) && pushedRefs.length) {
        (async ()=>{
          const branchUpdates = pushedRefs
            .filter(u => typeof u?.ref === 'string' && u.ref.startsWith('refs/heads/') && u.oldOid !== u.newOid)
            .map(u => ({ name: u.ref.slice('refs/heads/'.length), oldOid: u.oldOid, oid: u.newOid }));
          const updated = branchUpdates.filter(u => u.oid && u.oid !== ZERO);
          const deleted = branchUpdates.filter(u => u.oid === ZERO).map(u => u.name);
          if(updated.length || deleted.length) {
            const parts=[];
            if(updated.length) parts.push(`更新分支：${updated.map(b=>b.name).join('、')}`);
            if(deleted.length) parts.push(`删除分支：${deleted.join('、')}`);
            let latestSubject = '';
            if(updated[0]?.oid) {
              latestSubject = (await git(repo.name, ['log', '-1', '--format=%s', updated[0].oid], { allowFailure: true })).trim();
            }
            const latestMsg = latestSubject ? ` · 最新提交：${latestSubject}` : '';
            notifyRepoChange({
              repo,
              actor:user,
              eventType:'repo_push',
              title:`仓库「${repo.name}」有新的 Git 推送`,
              body:parts.join('；') + latestMsg,
              linkUrl:`/#/repos/${encodeURIComponent(repo.name)}${updated[0] ? '?ref=' + encodeURIComponent(updated[0].name) : ''}`,
              meta:{branches:updated.map(b=>b.name),deletedBranches:deleted},
            });
          }
          if(runCi && updated.length) await Promise.all(updated.map(b=>autoRun(repo,b.name,b.oid)));
        })().catch(e=>console.error('Push notification/CI dispatch:',e.message));
      }
    });
  }
  if(req.method!=='GET'&&req.method!=='HEAD')throw new HttpError(405,'不支持此请求方法。');
  const asset=assets.get(path);if(!asset)throw new HttpError(404,'未找到。');
  if(path.startsWith('/tools/')&&path.endsWith('.ps1'))res.setHeader('Content-Disposition','attachment; filename='+path.split('/').at(-1));
  return serveStatic(req,res,asset);
}
const version=(await git(null,['--version'])).trim();
for(const repo of db.prepare("SELECT * FROM repos WHERE status='ready'").all())await installHook(repo);
export const server=createServer((req,res)=>withRequestOrigin(req,()=>{
  handle(req,res).catch(error=>{
    if(res.headersSent||res.destroyed){res.destroy();return;}
    if(!(error instanceof HttpError))console.error('gitpolar request failed:',error.message);
    if(!req.complete){
      res.setHeader('Connection','close');
      req.resume();
    }
    json(res,{error:error instanceof HttpError?error.message:'服务器未能完成请求。'},error.status||500);
  });
}));
server.requestTimeout=0;
server.listen(port,host,()=>{
  console.log(`gitpolar listening on ${host}:${port}. Open ${origin.origin}`);
  console.log(`${version}; Smart HTTP + Git LFS enabled; workspace ${namespace}`);
});
startCI(changed);
const { startAlbumAI } = await import('./backend/album-ai.mjs');
const stopAlbumAI = startAlbumAI(events);
const stopWarehouseSync=startWarehouseSync();
const stopCainiaoSync=startCainiaoAutoSync();
const stopTrashCleanup=startProcurementTrashCleanup();
const stopProcurementNotify=startProcurementNotifications();
const stopHomeworkNotify=startHomeworkNotifications();
let stopping=false;
async function shutdown(){if(stopping)return;stopping=true;stopAlbumAI();stopWarehouseSync?.();stopCainiaoSync?.();stopTrashCleanup?.();await stopProcurementNotify?.();await stopHomeworkNotify?.();closeNotificationStreams();events.removeAllListeners();server.closeAllConnections();await shutdownFeishuCli();server.close(()=>process.exit(0));}
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
