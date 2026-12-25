import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { HttpError } from '../auth.mjs';

const DEFAULT_LAN_CA_PATH = '/etc/gitpolar/tls/gitpolar-lan-ca.crt';
const LAN_CA_ROUTES = new Set([
  '/serial/gitpolar-lan-ca.crt',
  '/serial/install-lan-ca.ps1',
  '/serial/install-lan-ca.cmd',
]);
const CMD_CONTENT_DISPOSITION =
  "attachment; filename=\"install-standrobot-cert.cmd\"; filename*=UTF-8''%E5%AE%89%E8%A3%85standrobot%E4%B8%B2%E5%8F%A3%E8%AF%81%E4%B9%A6.cmd";

let cachedEntry = null;

function buildPsScript(certB64, certSha256) {
  return [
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
    '',
  ].join('\r\n');
}

function buildCmdScript(certB64, certSha256) {
  return [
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
    '',
  ].join('\r\n');
}

async function loadLanCaBundle() {
  const caPath = process.env.LAN_CA_CERT_FILE || DEFAULT_LAN_CA_PATH;
  let st;
  try {
    st = await stat(caPath, { bigint: true });
  } catch (err) {
    if (err?.code === 'ENOENT') throw new HttpError(404, '未配置内网根证书。');
    throw err;
  }
  if (!st.isFile()) {
    throw new HttpError(404, '未配置内网根证书。');
  }
  const version = `${caPath}\0${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  if (cachedEntry?.version !== version) {
    const content = readFile(caPath).then(certBytes => {
      const certB64 = certBytes.toString('base64');
      const certSha256 = createHash('sha256').update(certBytes).digest('hex').toUpperCase();
      return {
        certBytes,
        psBuf: Buffer.from(buildPsScript(certB64, certSha256), 'utf8'),
        cmdBuf: Buffer.from(buildCmdScript(certB64, certSha256), 'utf8'),
      };
    });
    const entry = { version, content };
    cachedEntry = entry;
    content.catch(() => {
      if (cachedEntry === entry) cachedEntry = null;
    });
  }
  return cachedEntry.content;
}

export async function handleLanCaRequest(req, res, pathname) {
  if (!LAN_CA_ROUTES.has(pathname) || (req.method !== 'GET' && req.method !== 'HEAD')) {
    return false;
  }
  const bundle = await loadLanCaBundle();
  if (pathname === '/serial/gitpolar-lan-ca.crt') {
    res.writeHead(200, {
      'Content-Type': 'application/x-x509-ca-cert',
      'Content-Length': bundle.certBytes.byteLength,
      'Content-Disposition': 'attachment; filename="gitpolar-lan-ca.crt"',
    });
    res.end(req.method === 'HEAD' ? undefined : bundle.certBytes);
    return true;
  }
  if (pathname === '/serial/install-lan-ca.ps1') {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': bundle.psBuf.byteLength,
    });
    res.end(req.method === 'HEAD' ? undefined : bundle.psBuf);
    return true;
  }
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': bundle.cmdBuf.byteLength,
    'Content-Disposition': CMD_CONTENT_DISPOSITION,
  });
  res.end(req.method === 'HEAD' ? undefined : bundle.cmdBuf);
  return true;
}
