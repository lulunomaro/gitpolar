import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomTmpRoot } from './config.mjs';

const MAX_SOURCE_BYTES = 128 * 1024;
const MAX_STDIN_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_COMPILE_OUTPUT_BYTES = 64 * 1024;
const COMPILE_TIMEOUT_MS = 10_000;
const DEFAULT_TIME_LIMIT_MS = 2000;
const MIN_TIME_LIMIT_MS = 200;
const MAX_TIME_LIMIT_MS = 10_000;
const DEFAULT_MEMORY_LIMIT_MB = 256;
const MAX_CONCURRENT_RUNS = Math.max(1, Number(process.env.EXAM_MAX_CONCURRENT_RUNS || 3));
const MAX_QUEUED_RUNS = Math.max(4, Number(process.env.EXAM_MAX_QUEUED_RUNS || 24));
const QUEUE_WAIT_TIMEOUT_MS = Math.max(2000, Number(process.env.EXAM_QUEUE_WAIT_TIMEOUT_MS || 20_000));

const SUPPORTED_LANGUAGES = new Set(['c', 'python']);

let activeRuns = 0;
const waitQueue = [];

function acquireSlot() {
  if (activeRuns < MAX_CONCURRENT_RUNS) {
    activeRuns++;
    return Promise.resolve({ acquired: true });
  }
  if (waitQueue.length >= MAX_QUEUED_RUNS) {
    return Promise.resolve({ acquired: false, reason: '当前在线编译评测队列已满，请稍后再试。' });
  }
  return new Promise((resolve) => {
    const entry = {
      timer: null,
      grant() {
        clearTimeout(entry.timer);
        activeRuns++;
        resolve({ acquired: true });
      },
    };
    entry.timer = setTimeout(() => {
      const idx = waitQueue.indexOf(entry);
      if (idx !== -1) waitQueue.splice(idx, 1);
      resolve({ acquired: false, reason: '等待评测槽位超时，请稍后再试。' });
    }, QUEUE_WAIT_TIMEOUT_MS);
    waitQueue.push(entry);
  });
}

function releaseSlot() {
  activeRuns = Math.max(0, activeRuns - 1);
  const next = waitQueue.shift();
  if (next) next.grant();
}

function probeBinary(cmd, args, pattern) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const combined = String(out || '').trim();
    if (!pattern || pattern.test(combined)) {
      return { ok: true, bin: cmd, version: combined.split(/\r?\n/)[0].trim() };
    }
  } catch (error) {
    const combined = `${error?.stdout || ''}\n${error?.stderr || ''}`.trim();
    if (error?.status === 0 && (!pattern || pattern.test(combined))) {
      return { ok: true, bin: cmd, version: combined.split(/\r?\n/)[0].trim() };
    }
  }
  return null;
}

function detectGcc() {
  const candidates = [];
  if (process.env.EXAM_GCC_BIN) candidates.push(process.env.EXAM_GCC_BIN);
  candidates.push('gcc');
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\msys64\\ucrt64\\bin\\gcc.exe',
      'C:\\msys64\\mingw64\\bin\\gcc.exe',
      'C:\\mingw64\\bin\\gcc.exe',
      'C:\\TDM-GCC-64\\bin\\gcc.exe',
    );
  }
  for (const candidate of candidates) {
    if (candidate.includes('\\') || candidate.includes('/')) {
      if (!existsSync(candidate)) continue;
    }
    const found = probeBinary(candidate, ['--version'], /gcc/i);
    if (found) return found;
  }
  return { ok: false, bin: null, version: '' };
}

function detectPython() {
  const candidates = [];
  if (process.env.EXAM_PYTHON_BIN) candidates.push(process.env.EXAM_PYTHON_BIN);
  if (process.platform === 'win32') {
    candidates.push('python', 'python3');
    if (process.env.LOCALAPPDATA) {
      for (const ver of ['Python313', 'Python312', 'Python311', 'Python310']) {
        candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'Python', ver, 'python.exe'));
      }
    }
  } else {
    candidates.push('python3', 'python');
  }
  for (const candidate of candidates) {
    if (candidate.includes('\\') || candidate.includes('/')) {
      if (!existsSync(candidate)) continue;
    }
    const found = probeBinary(candidate, ['-c', 'import sys; print(f"Python {sys.version.split()[0]}")'], /^Python 3\.\d+/i);
    if (found) return found;
  }
  return { ok: false, bin: null, version: '' };
}

function buildLinuxBwrapBaseArgs(workDir, { extraRoBinds = [] } = {}) {
  const args = ['--unshare-net', '--unshare-pid', '--die-with-parent', '--new-session'];
  for (const ro of ['/usr', '/bin', '/lib', '/lib64', '/etc/alternatives', '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d']) {
    if (existsSync(ro)) args.push('--ro-bind', ro, ro);
  }
  args.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--bind', workDir, '/work', '--chdir', '/work');
  for (const [hostPath, guestPath] of extraRoBinds) {
    args.push('--ro-bind', hostPath, guestPath);
  }
  return args;
}

function detectLinuxIsolation() {
  if (process.platform !== 'linux') return { bwrap: false, prlimit: false };
  const prlimit = Boolean(probeBinary('prlimit', ['--version'], /prlimit/i));
  let bwrap = false;
  if (process.env.EXAM_DISABLE_BWRAP !== '1' && probeBinary('bwrap', ['--version'], /bubblewrap/i)) {
    try {
      const testArgs = [...buildLinuxBwrapBaseArgs(tmpdir()), '--', '/bin/true'];
      execFileSync('bwrap', testArgs, { timeout: 3000, stdio: 'ignore' });
      bwrap = true;
    } catch {
      bwrap = false;
    }
  }
  return { bwrap, prlimit };
}

function unsafeLocalRunnerPermitted() {
  return process.env.NODE_ENV === 'test' || process.env.EXAM_ALLOW_UNSAFE_LOCAL_RUNNER === '1';
}

let cachedCapabilities = null;

export function getRunnerCapabilities(forceRefresh = false) {
  if (cachedCapabilities && !forceRefresh) return cachedCapabilities;
  const goJudgeUrl = String(process.env.EXAM_SANDBOX_URL || '').trim().replace(/\/+$/, '');
  if (goJudgeUrl) {
    cachedCapabilities = {
      mode: 'go-judge',
      sandboxUrl: goJudgeUrl,
      platform: process.platform,
      isolation: 'go-judge',
      isolated: true,
      disabledReason: '',
      languages: {
        c: { available: true, version: 'go-judge gcc' },
        python: { available: true, version: 'go-judge python3' },
      },
      limits: {
        maxSourceBytes: MAX_SOURCE_BYTES,
        maxStdinBytes: MAX_STDIN_BYTES,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        maxTimeLimitMs: MAX_TIME_LIMIT_MS,
      },
    };
    return cachedCapabilities;
  }

  const gcc = detectGcc();
  const python = detectPython();
  const linuxIso = detectLinuxIsolation();
  const isolated = process.platform === 'linux' && linuxIso.bwrap;
  const allowExecution = isolated || unsafeLocalRunnerPermitted();
  const isolation = isolated
    ? 'linux-bwrap'
    : (allowExecution
        ? (process.platform === 'linux' ? (linuxIso.prlimit ? 'linux-unsafe-local' : 'linux-unsafe-local') : 'windows-unsafe-local')
        : 'disabled');
  const disabledReason = allowExecution
    ? ''
    : '未检测到可用的隔离沙箱（bubblewrap 或 EXAM_SANDBOX_URL），在线编译运行已安全停用；请在 Linux 宿主机启用 bubblewrap 或部署 go-judge（仅本地测试可设置 EXAM_ALLOW_UNSAFE_LOCAL_RUNNER=1）。';

  cachedCapabilities = {
    mode: allowExecution ? 'local' : 'disabled',
    platform: process.platform,
    isolation,
    isolated,
    disabledReason,
    bwrap: linuxIso.bwrap,
    prlimit: linuxIso.prlimit,
    gccBin: gcc.bin,
    pythonBin: python.bin,
    languages: {
      c: { available: allowExecution && gcc.ok, version: allowExecution ? gcc.version : '' },
      python: { available: allowExecution && python.ok, version: allowExecution ? python.version : '' },
    },
    limits: {
      maxSourceBytes: MAX_SOURCE_BYTES,
      maxStdinBytes: MAX_STDIN_BYTES,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      maxTimeLimitMs: MAX_TIME_LIMIT_MS,
    },
  };
  return cachedCapabilities;
}

export function getPublicRunnerCapabilities(forceRefresh = false) {
  const caps = getRunnerCapabilities(forceRefresh);
  return {
    mode: caps.mode,
    isolation: caps.isolation,
    isolated: caps.isolated,
    disabledReason: caps.disabledReason,
    languages: {
      c: { available: Boolean(caps.languages.c.available) },
      python: { available: Boolean(caps.languages.python.available) },
    },
    limits: caps.limits,
  };
}

export function normalizeLanguage(language) {
  const value = String(language || '').trim().toLowerCase();
  if (value === 'py' || value === 'python3') return 'python';
  if (value === 'c' || value === 'python') return value;
  return '';
}

function validateSourceCode(language, code) {
  if (!SUPPORTED_LANGUAGES.has(language)) {
    return '暂仅支持 C 语言（c）与 Python（python）在线编译运行。';
  }
  if (typeof code !== 'string') return '代码内容无效。';
  if (!code.trim()) return '请先编写代码后再编译或运行。';
  if (Buffer.byteLength(code, 'utf8') > MAX_SOURCE_BYTES) {
    return `代码体积超过上限（最大 ${Math.round(MAX_SOURCE_BYTES / 1024)} KiB）。`;
  }
  if (language === 'c') {
    const normalized = code.replace(/\\\r?\n/g, '');
    const includeMatches = normalized.matchAll(/#\s*(?:include|include_next|import)\s*[<"]([^>"\r\n]+)[>"]/gi);
    for (const match of includeMatches) {
      const target = match[1].trim();
      if (target.startsWith('/') || target.includes('..') || target.includes('\\') || /^[a-zA-Z]:/.test(target)) {
        return `不允许包含非标准路径头文件：${target}`;
      }
    }
    if (/#\s*include_next\b/i.test(normalized)) {
      return '不允许使用 #include_next 预处理指令。';
    }
    if (/\.incbin\b/i.test(normalized)) {
      return '不允许在代码中使用 .incbin 内联汇编指令。';
    }
  }
  return '';
}

function sanitizeOutput(text, dirs = []) {
  if (!text) return '';
  let result = String(text);
  for (const dir of dirs) {
    if (!dir) continue;
    const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(escaped + '[/\\\\]?', 'gi'), '');
  }
  return result.replace(/\/work\//g, '').replace(/\/exam-bin\//g, '');
}

function cleanEnv(workDir, binPaths = []) {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const pathParts = [
      ...binPaths.filter(Boolean).map((p) => (p.includes('\\') || p.includes('/') ? dirname(p) : '')).filter(Boolean),
      join(sysRoot, 'System32'),
      sysRoot,
    ];
    if (process.env.PATH) {
      for (const seg of process.env.PATH.split(';')) {
        const lower = seg.toLowerCase();
        if (lower.includes('mingw') || lower.includes('msys64') || lower.includes('python')) {
          pathParts.push(seg);
        }
      }
    }
    const dedup = [...new Set(pathParts.filter(Boolean))];
    return {
      SystemRoot: sysRoot,
      WINDIR: process.env.WINDIR || sysRoot,
      TEMP: workDir,
      TMP: workDir,
      PATH: dedup.join(';'),
      PYTHONIOENCODING: 'utf-8',
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONUNBUFFERED: '1',
    };
  }
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/work',
    TMPDIR: '/tmp',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
  };
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      // Run taskkill /T FIRST before killing parent directly so Windows can walk descendant PIDs.
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      const fallback = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 200);
      killer.once('close', () => {
        clearTimeout(fallback);
        try { if (child.exitCode === null) child.kill('SIGKILL'); } catch {}
      });
      killer.once('error', () => {
        clearTimeout(fallback);
        try { child.kill('SIGKILL'); } catch {}
      });
    } else {
      // Kill entire process group even if the leader already exited while descendants hold stdout open.
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {}
    }
  } catch {
    // Process group already gone.
  }
}

function spawnBounded(cmd, args, { cwd, env, stdin = '', timeoutMs = DEFAULT_TIME_LIMIT_MS, maxOutputBytes = MAX_OUTPUT_BYTES }) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(cmd, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputExceeded = false;
    let finished = false;
    let forceFinishTimer = null;

    const done = (code, signal, spawnError = null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(forceFinishTimer);
      // Ensure no orphaned descendant processes survive after exit.
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }
      const durationMs = Math.max(1, Math.round(performance.now() - started));
      resolve({
        exitCode: code,
        signal,
        spawnError: spawnError ? spawnError.message : null,
        timedOut,
        outputExceeded,
        durationMs,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    };

    const terminate = () => {
      killProcessTree(child);
      try { child.stdin.destroy(); } catch {}
      try { child.stdout.destroy(); } catch {}
      try { child.stderr.destroy(); } catch {}
      clearTimeout(forceFinishTimer);
      forceFinishTimer = setTimeout(() => {
        done(child.exitCode ?? -1, child.signalCode || 'SIGKILL', null);
      }, 1000);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (stdoutBytes >= maxOutputBytes) {
        outputExceeded = true;
        terminate();
        return;
      }
      const remain = maxOutputBytes - stdoutBytes;
      if (chunk.length > remain) {
        stdoutChunks.push(chunk.subarray(0, remain));
        stdoutBytes += remain;
        outputExceeded = true;
        terminate();
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= maxOutputBytes) return;
      const remain = maxOutputBytes - stderrBytes;
      if (chunk.length > remain) {
        stderrChunks.push(chunk.subarray(0, remain));
        stderrBytes += remain;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on('error', (error) => done(-1, null, error));
    child.on('exit', () => {
      // If parent exited but a detached grandchild still holds stdout/stderr open, force cleanup after 300ms.
      if (!finished) {
        clearTimeout(forceFinishTimer);
        forceFinishTimer = setTimeout(() => {
          killProcessTree(child);
          try { child.stdout.destroy(); } catch {}
          try { child.stderr.destroy(); } catch {}
          done(child.exitCode ?? 0, child.signalCode, null);
        }, 300);
      }
    });
    child.on('close', (code, signal) => done(code, signal, null));

    child.stdin.on('error', () => {});
    if (stdin) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

function wrapLinuxSandboxedCommand(caps, workDir, cmd, args, {
  timeLimitMs,
  memoryLimitMb,
  fsizeBytes = 4 * 1024 * 1024,
  extraRoBinds = [],
  isPython = false,
  isCompile = false,
}) {
  if (process.platform !== 'linux') {
    return { cmd, args };
  }
  const cpuSec = Math.max(1, Math.ceil(timeLimitMs / 1000) + 1);
  const asBytes = Math.max(memoryLimitMb, isCompile ? 768 : (isPython ? 512 : 256)) * 1024 * 1024;
  let finalCmd = cmd;
  let finalArgs = args;

  if (caps.prlimit) {
    finalArgs = [
      `--cpu=${cpuSec}`,
      `--fsize=${fsizeBytes}`,
      `--as=${asBytes}`,
      '--',
      finalCmd,
      ...finalArgs,
    ];
    finalCmd = 'prlimit';
  }
  if (caps.bwrap) {
    finalArgs = [...buildLinuxBwrapBaseArgs(workDir, { extraRoBinds }), '--', finalCmd, ...finalArgs];
    finalCmd = 'bwrap';
  }
  return { cmd: finalCmd, args: finalArgs };
}

export function normalizeCompareOutput(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n+$/g, '');
}

export function outputsMatch(actual, expected) {
  return normalizeCompareOutput(actual) === normalizeCompareOutput(expected);
}

async function runViaGoJudge(caps, { language, code, testCases, timeLimitMs, memoryLimitMb }) {
  const endpoint = `${caps.sandboxUrl}/run`;
  const cpuLimitNs = timeLimitMs * 1_000_000;
  const memoryLimitBytes = memoryLimitMb * 1024 * 1024;
  let compiledFileId = null;
  let compileOutput = '';
  let compileDurationMs = 0;

  try {
    if (language === 'c') {
      const started = performance.now();
      const compileRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(COMPILE_TIMEOUT_MS + 8000),
        body: JSON.stringify({
          cmd: [{
            args: ['/usr/bin/gcc', '-std=c11', '-O2', '-Wall', '-Wextra', 'main.c', '-o', 'main', '-lm'],
            env: ['PATH=/usr/bin:/bin'],
            files: [
              { content: '' },
              { name: 'stdout', max: MAX_COMPILE_OUTPUT_BYTES },
              { name: 'stderr', max: MAX_COMPILE_OUTPUT_BYTES },
            ],
            cpuLimit: COMPILE_TIMEOUT_MS * 1_000_000,
            clockLimit: COMPILE_TIMEOUT_MS * 1_000_000,
            memoryLimit: 512 * 1024 * 1024,
            procLimit: 64,
            copyIn: { 'main.c': { content: code } },
            copyOut: ['stdout', 'stderr'],
            copyOutCached: ['main'],
          }],
        }),
      });
      compileDurationMs = Math.max(1, Math.round(performance.now() - started));
      if (!compileRes.ok) throw new Error(`沙箱服务返回状态 ${compileRes.status}`);
      const [item] = await compileRes.json();
      compileOutput = `${item?.files?.stdout || ''}${item?.files?.stderr || ''}`.trim();
      compiledFileId = item?.fileIds?.main || null;
      if (item?.status !== 'Accepted' || !compiledFileId) {
        return {
          status: 'CE',
          compiled: false,
          compileOutput: compileOutput || `编译失败（${item?.status || 'CE'}）`,
          compileDurationMs,
          cases: [],
        };
      }
    }

    const cases = [];
    for (const tc of testCases) {
      const cmdSpec = language === 'c'
        ? {
            args: ['./main'],
            copyIn: { main: { fileId: compiledFileId } },
          }
        : {
            args: ['/usr/bin/python3', '-I', '-B', 'main.py'],
            copyIn: { 'main.py': { content: code } },
          };
      const started = performance.now();
      const runRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(timeLimitMs + 8000),
        body: JSON.stringify({
          cmd: [{
            ...cmdSpec,
            env: ['PATH=/usr/bin:/bin', 'PYTHONIOENCODING=utf-8', 'PYTHONDONTWRITEBYTECODE=1'],
            files: [
              { content: String(tc.input ?? '') },
              { name: 'stdout', max: MAX_OUTPUT_BYTES },
              { name: 'stderr', max: MAX_OUTPUT_BYTES },
            ],
            cpuLimit: cpuLimitNs,
            clockLimit: (timeLimitMs + 1000) * 1_000_000,
            memoryLimit: memoryLimitBytes,
            procLimit: 32,
            copyOut: ['stdout', 'stderr'],
          }],
        }),
      });
      const wallMs = Math.max(1, Math.round(performance.now() - started));
      if (!runRes.ok) throw new Error(`沙箱执行返回状态 ${runRes.status}`);
      const [item] = await runRes.json();
      const stdout = item?.files?.stdout || '';
      const stderr = item?.files?.stderr || '';
      const durationMs = Math.max(1, Math.round((item?.time || 0) / 1_000_000) || wallMs);
      let status = 'OK';
      if (item?.status === 'Time Limit Exceeded') status = 'TLE';
      else if (item?.status === 'Memory Limit Exceeded') status = 'MLE';
      else if (item?.status === 'Output Limit Exceeded') status = 'OLE';
      else if (item?.status !== 'Accepted') status = 'RE';
      else if (tc.expectedOutput !== undefined) {
        status = outputsMatch(stdout, tc.expectedOutput) ? 'AC' : 'WA';
      }
      cases.push({
        id: tc.id,
        label: tc.label || '',
        hidden: Boolean(tc.hidden),
        status,
        passed: status === 'AC' || status === 'OK',
        exitCode: item?.exitStatus ?? 0,
        durationMs,
        stdout,
        stderr,
      });
    }

    return {
      status: 'DONE',
      compiled: true,
      compileOutput,
      compileDurationMs,
      cases,
    };
  } finally {
    if (compiledFileId) {
      fetch(`${caps.sandboxUrl}/file/${encodeURIComponent(compiledFileId)}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(4000),
      }).catch(() => {});
    }
  }
}

async function executeCases({ language, code, testCases, timeLimitMs = DEFAULT_TIME_LIMIT_MS, memoryLimitMb = DEFAULT_MEMORY_LIMIT_MB }) {
  const lang = normalizeLanguage(language);
  const validationError = validateSourceCode(lang, code);
  if (validationError) {
    return {
      ok: false,
      status: 'INVALID',
      compiled: false,
      compileOutput: validationError,
      compileDurationMs: 0,
      cases: [],
    };
  }
  for (const tc of testCases) {
    if (Buffer.byteLength(String(tc.input ?? ''), 'utf8') > MAX_STDIN_BYTES) {
      return {
        ok: false,
        status: 'INVALID',
        compiled: false,
        compileOutput: `标准输入体积超过上限（最大 ${Math.round(MAX_STDIN_BYTES / 1024)} KiB）。`,
        compileDurationMs: 0,
        cases: [],
      };
    }
  }

  const caps = getRunnerCapabilities();
  if (!caps.languages[lang]?.available) {
    return {
      ok: false,
      status: 'UNAVAILABLE',
      compiled: false,
      compileOutput: caps.disabledReason || (lang === 'c'
        ? '服务器当前未检测到 gcc 编译器，请联系管理员安装 gcc 或配置 EXAM_SANDBOX_URL。'
        : '服务器当前未检测到 Python 3 解释器，请联系管理员安装 python3 或配置 EXAM_SANDBOX_URL。'),
      compileDurationMs: 0,
      cases: [],
    };
  }

  const boundedTimeMs = Math.min(MAX_TIME_LIMIT_MS, Math.max(MIN_TIME_LIMIT_MS, Number(timeLimitMs) || DEFAULT_TIME_LIMIT_MS));
  const boundedMemMb = Math.min(1024, Math.max(64, Number(memoryLimitMb) || DEFAULT_MEMORY_LIMIT_MB));

  const slot = await acquireSlot();
  if (!slot.acquired) {
    return {
      ok: false,
      status: 'BUSY',
      compiled: false,
      compileOutput: slot.reason,
      compileDurationMs: 0,
      cases: [],
    };
  }

  let rootDir = '';
  try {
    if (caps.mode === 'go-judge') {
      const result = await runViaGoJudge(caps, {
        language: lang,
        code,
        testCases,
        timeLimitMs: boundedTimeMs,
        memoryLimitMb: boundedMemMb,
      });
      return { ok: true, language: lang, ...result };
    }

    const baseTmp = existsSync(randomTmpRoot) ? randomTmpRoot : tmpdir();
    rootDir = await mkdtemp(join(baseTmp, 'gitpolar-exam-run-'));
    const buildDir = join(rootDir, 'build');
    await mkdir(buildDir, { recursive: true });

    let compileOutput = '';
    let compileDurationMs = 0;
    const exeName = process.platform === 'win32' ? 'main.exe' : 'main';
    const exePath = join(buildDir, exeName);
    const pySourcePath = join(buildDir, 'main.py');

    if (lang === 'c') {
      await writeFile(join(buildDir, 'main.c'), code, 'utf8');
      const rawCompileArgs = ['-std=c11', '-O2', '-Wall', '-Wextra', '-fno-diagnostics-color', 'main.c', '-o', exeName, '-lm'];
      const wrappedCompile = wrapLinuxSandboxedCommand(caps, buildDir, caps.gccBin, rawCompileArgs, {
        timeLimitMs: COMPILE_TIMEOUT_MS,
        memoryLimitMb: 768,
        fsizeBytes: 32 * 1024 * 1024,
        isCompile: true,
      });
      const compiled = await spawnBounded(wrappedCompile.cmd, wrappedCompile.args, {
        cwd: buildDir,
        env: cleanEnv(buildDir, [caps.gccBin]),
        timeoutMs: COMPILE_TIMEOUT_MS,
        maxOutputBytes: MAX_COMPILE_OUTPUT_BYTES,
      });
      compileDurationMs = compiled.durationMs;
      compileOutput = sanitizeOutput(`${compiled.stdout}${compiled.stderr}`.trim(), [buildDir, rootDir]);
      if (compiled.timedOut) {
        return {
          ok: true,
          language: lang,
          status: 'CE',
          compiled: false,
          compileOutput: compileOutput || '编译超时（超过 10 秒）。',
          compileDurationMs,
          cases: [],
        };
      }
      if (compiled.spawnError || compiled.exitCode !== 0 || !existsSync(exePath)) {
        return {
          ok: true,
          language: lang,
          status: 'CE',
          compiled: false,
          compileOutput: compileOutput || compiled.spawnError || `编译失败（退出码 ${compiled.exitCode}）。`,
          compileDurationMs,
          cases: [],
        };
      }
    } else {
      await writeFile(pySourcePath, code, 'utf8');
    }

    const cases = [];
    for (let idx = 0; idx < testCases.length; idx++) {
      const tc = testCases[idx];
      // Isolate every test case in its own fresh writable directory.
      const caseDir = join(rootDir, `case-${idx}`);
      await mkdir(caseDir, { recursive: true });

      let rawCmd;
      let rawArgs;
      let extraRoBinds = [];
      if (lang === 'c') {
        if (caps.bwrap) {
          extraRoBinds = [[exePath, '/exam-bin/main']];
          rawCmd = '/exam-bin/main';
          rawArgs = [];
        } else {
          const caseExe = join(caseDir, exeName);
          await copyFile(exePath, caseExe);
          rawCmd = caseExe;
          rawArgs = [];
        }
      } else if (caps.bwrap) {
        extraRoBinds = [[pySourcePath, '/exam-bin/main.py']];
        rawCmd = caps.pythonBin;
        rawArgs = ['-I', '-B', '/exam-bin/main.py'];
      } else {
        const casePy = join(caseDir, 'main.py');
        await copyFile(pySourcePath, casePy);
        rawCmd = caps.pythonBin;
        rawArgs = ['-I', '-B', casePy];
      }

      const wrapped = wrapLinuxSandboxedCommand(caps, caseDir, rawCmd, rawArgs, {
        timeLimitMs: boundedTimeMs,
        memoryLimitMb: boundedMemMb,
        extraRoBinds,
        isPython: lang === 'python',
      });
      const res = await spawnBounded(wrapped.cmd, wrapped.args, {
        cwd: caseDir,
        env: cleanEnv(caseDir, [caps.gccBin, caps.pythonBin]),
        stdin: String(tc.input ?? ''),
        timeoutMs: boundedTimeMs + 300,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      });
      const stdout = sanitizeOutput(res.stdout, [caseDir, buildDir, rootDir]);
      const stderr = sanitizeOutput(res.stderr, [caseDir, buildDir, rootDir]);
      let status = 'OK';
      if (res.timedOut) status = 'TLE';
      else if (res.outputExceeded) status = 'OLE';
      else if (res.spawnError || res.exitCode !== 0) status = 'RE';
      else if (tc.expectedOutput !== undefined) {
        status = outputsMatch(stdout, tc.expectedOutput) ? 'AC' : 'WA';
      }
      cases.push({
        id: tc.id,
        label: tc.label || '',
        hidden: Boolean(tc.hidden),
        status,
        passed: status === 'AC' || status === 'OK',
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        stdout,
        stderr: stderr || res.spawnError || '',
      });
    }

    return {
      ok: true,
      language: lang,
      status: 'DONE',
      compiled: true,
      compileOutput,
      compileDurationMs,
      cases,
    };
  } finally {
    if (rootDir) {
      await rm(rootDir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    }
    releaseSlot();
  }
}

const PYTHON_SYNTAX_CHECK_SCRIPT = [
  'import pathlib, sys, traceback',
  'try:',
  '    compile(pathlib.Path(sys.argv[1]).read_bytes(), "main.py", "exec")',
  'except (SyntaxError, ValueError) as e:',
  '    traceback.print_exception(type(e), e, None, file=sys.stderr)',
  '    sys.exit(1)',
].join('\n');

export async function compileCode({ language, code }) {
  const lang = normalizeLanguage(language);
  const validationError = validateSourceCode(lang, code);
  if (validationError) {
    return {
      ok: false,
      mode: 'compile',
      language: lang,
      status: 'INVALID',
      compiled: false,
      compileOutput: validationError,
      compileDurationMs: 0,
    };
  }

  const caps = getRunnerCapabilities();
  if (!caps.languages[lang]?.available) {
    return {
      ok: false,
      mode: 'compile',
      language: lang,
      status: 'UNAVAILABLE',
      compiled: false,
      compileOutput: caps.disabledReason || (lang === 'c'
        ? '服务器当前未检测到 gcc 编译器，请联系管理员安装 gcc 或配置 EXAM_SANDBOX_URL。'
        : '服务器当前未检测到 Python 3 解释器，请联系管理员安装 python3 或配置 EXAM_SANDBOX_URL。'),
      compileDurationMs: 0,
    };
  }

  const slot = await acquireSlot();
  if (!slot.acquired) {
    return {
      ok: false,
      mode: 'compile',
      language: lang,
      status: 'BUSY',
      compiled: false,
      compileOutput: slot.reason,
      compileDurationMs: 0,
    };
  }

  let rootDir = '';
  try {
    if (caps.mode === 'go-judge') {
      const endpoint = `${caps.sandboxUrl}/run`;
      const started = performance.now();
      const cmdSpec = lang === 'c'
        ? {
            args: ['/usr/bin/gcc', '-std=c11', '-O2', '-Wall', '-Wextra', '-fno-diagnostics-color', 'main.c', '-o', 'main', '-lm'],
            env: ['PATH=/usr/bin:/bin'],
            copyIn: { 'main.c': { content: code } },
          }
        : {
            args: ['/usr/bin/python3', '-I', '-B', '-c', PYTHON_SYNTAX_CHECK_SCRIPT, 'main.py'],
            env: ['PATH=/usr/bin:/bin', 'PYTHONIOENCODING=utf-8', 'PYTHONDONTWRITEBYTECODE=1'],
            copyIn: { 'main.py': { content: code } },
          };
      const compileRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(COMPILE_TIMEOUT_MS + 8000),
        body: JSON.stringify({
          cmd: [{
            ...cmdSpec,
            files: [
              { content: '' },
              { name: 'stdout', max: MAX_COMPILE_OUTPUT_BYTES },
              { name: 'stderr', max: MAX_COMPILE_OUTPUT_BYTES },
            ],
            cpuLimit: COMPILE_TIMEOUT_MS * 1_000_000,
            clockLimit: COMPILE_TIMEOUT_MS * 1_000_000,
            memoryLimit: 512 * 1024 * 1024,
            procLimit: 64,
            copyOut: ['stdout', 'stderr'],
          }],
        }),
      });
      const compileDurationMs = Math.max(1, Math.round(performance.now() - started));
      if (!compileRes.ok) throw new Error(`沙箱服务返回状态 ${compileRes.status}`);
      const [item] = await compileRes.json();
      const compileOutput = `${item?.files?.stdout || ''}${item?.files?.stderr || ''}`.trim();
      const ok = item?.status === 'Accepted';
      return {
        ok: true,
        mode: 'compile',
        language: lang,
        status: ok ? 'OK' : 'CE',
        compiled: ok,
        compileOutput: ok ? compileOutput : (compileOutput || `编译失败（${item?.status || 'CE'}）`),
        compileDurationMs,
      };
    }

    const baseTmp = existsSync(randomTmpRoot) ? randomTmpRoot : tmpdir();
    rootDir = await mkdtemp(join(baseTmp, 'gitpolar-exam-compile-'));
    const buildDir = join(rootDir, 'build');
    await mkdir(buildDir, { recursive: true });

    if (lang === 'c') {
      const exeName = process.platform === 'win32' ? 'main.exe' : 'main';
      const exePath = join(buildDir, exeName);
      await writeFile(join(buildDir, 'main.c'), code, 'utf8');
      const rawCompileArgs = ['-std=c11', '-O2', '-Wall', '-Wextra', '-fno-diagnostics-color', 'main.c', '-o', exeName, '-lm'];
      const wrappedCompile = wrapLinuxSandboxedCommand(caps, buildDir, caps.gccBin, rawCompileArgs, {
        timeLimitMs: COMPILE_TIMEOUT_MS,
        memoryLimitMb: 768,
        fsizeBytes: 32 * 1024 * 1024,
        isCompile: true,
      });
      const compiled = await spawnBounded(wrappedCompile.cmd, wrappedCompile.args, {
        cwd: buildDir,
        env: cleanEnv(buildDir, [caps.gccBin]),
        timeoutMs: COMPILE_TIMEOUT_MS,
        maxOutputBytes: MAX_COMPILE_OUTPUT_BYTES,
      });
      const compileOutput = sanitizeOutput(`${compiled.stdout}${compiled.stderr}`.trim(), [buildDir, rootDir]);
      if (compiled.timedOut) {
        return {
          ok: true,
          mode: 'compile',
          language: lang,
          status: 'CE',
          compiled: false,
          compileOutput: compileOutput || '编译超时（超过 10 秒）。',
          compileDurationMs: compiled.durationMs,
        };
      }
      const success = !compiled.spawnError && compiled.exitCode === 0 && existsSync(exePath);
      return {
        ok: true,
        mode: 'compile',
        language: lang,
        status: success ? 'OK' : 'CE',
        compiled: success,
        compileOutput: success ? compileOutput : (compileOutput || (compiled.spawnError ? '编译器启动失败，请联系管理员检查评测环境。' : `编译失败（退出码 ${compiled.exitCode}）。`)),
        compileDurationMs: compiled.durationMs,
      };
    }

    const pySourcePath = join(buildDir, 'main.py');
    await writeFile(pySourcePath, code, 'utf8');
    const targetPyPath = caps.bwrap ? '/work/main.py' : pySourcePath;
    const rawArgs = ['-I', '-B', '-c', PYTHON_SYNTAX_CHECK_SCRIPT, targetPyPath];
    const wrapped = wrapLinuxSandboxedCommand(caps, buildDir, caps.pythonBin, rawArgs, {
      timeLimitMs: COMPILE_TIMEOUT_MS,
      memoryLimitMb: 512,
      fsizeBytes: 4 * 1024 * 1024,
      isPython: true,
      isCompile: true,
    });
    const checked = await spawnBounded(wrapped.cmd, wrapped.args, {
      cwd: buildDir,
      env: cleanEnv(buildDir, [caps.pythonBin]),
      timeoutMs: COMPILE_TIMEOUT_MS,
      maxOutputBytes: MAX_COMPILE_OUTPUT_BYTES,
    });
    const compileOutput = sanitizeOutput(`${checked.stdout}${checked.stderr}`.trim(), [buildDir, rootDir]);
    if (checked.timedOut) {
      return {
        ok: true,
        mode: 'compile',
        language: lang,
        status: 'CE',
        compiled: false,
        compileOutput: compileOutput || '语法检查超时（超过 10 秒）。',
        compileDurationMs: checked.durationMs,
      };
    }
    const success = !checked.spawnError && checked.exitCode === 0;
    return {
      ok: true,
      mode: 'compile',
      language: lang,
      status: success ? 'OK' : 'CE',
      compiled: success,
      compileOutput: success ? compileOutput : (compileOutput || (checked.spawnError ? '解释器启动失败，请联系管理员检查评测环境。' : `语法检查失败（退出码 ${checked.exitCode}）。`)),
      compileDurationMs: checked.durationMs,
    };
  } finally {
    if (rootDir) {
      await rm(rootDir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    }
    releaseSlot();
  }
}

export async function runCode({ language, code, stdin = '', timeLimitMs = DEFAULT_TIME_LIMIT_MS, memoryLimitMb = DEFAULT_MEMORY_LIMIT_MB }) {
  const result = await executeCases({
    language,
    code,
    testCases: [{ id: 'custom', label: '自测运行', input: String(stdin ?? '') }],
    timeLimitMs,
    memoryLimitMb,
  });
  if (!result.ok || !result.compiled) {
    return {
      ok: result.ok,
      language: result.language || normalizeLanguage(language),
      status: result.status,
      compiled: false,
      compileOutput: result.compileOutput,
      compileDurationMs: result.compileDurationMs,
      stdout: '',
      stderr: '',
      exitCode: null,
      durationMs: 0,
    };
  }
  const single = result.cases[0];
  return {
    ok: true,
    language: result.language,
    status: single.status,
    compiled: true,
    compileOutput: result.compileOutput,
    compileDurationMs: result.compileDurationMs,
    stdout: single.stdout,
    stderr: single.stderr,
    exitCode: single.exitCode,
    durationMs: single.durationMs,
  };
}

export async function judgeCode({ language, code, testCases = [], timeLimitMs = DEFAULT_TIME_LIMIT_MS, memoryLimitMb = DEFAULT_MEMORY_LIMIT_MB }) {
  const normalizedCases = testCases.map((tc, index) => ({
    id: tc.id || `tc-${index + 1}`,
    label: tc.label || `测试点 ${index + 1}`,
    input: String(tc.input ?? ''),
    expectedOutput: String(tc.expectedOutput ?? ''),
    score: Number.isFinite(Number(tc.score)) ? Math.max(0, Number(tc.score)) : 0,
    hidden: Boolean(tc.hidden),
  }));
  const result = await executeCases({
    language,
    code,
    testCases: normalizedCases,
    timeLimitMs,
    memoryLimitMb,
  });
  if (!result.ok || !result.compiled) {
    return {
      ok: result.ok,
      language: result.language || normalizeLanguage(language),
      status: result.status,
      compiled: false,
      compileOutput: result.compileOutput,
      compileDurationMs: result.compileDurationMs,
      passedCount: 0,
      totalCount: normalizedCases.length,
      cases: [],
    };
  }
  const cases = result.cases.map((item, idx) => ({
    ...item,
    score: normalizedCases[idx].score,
    input: normalizedCases[idx].input,
    expectedOutput: normalizedCases[idx].expectedOutput,
  }));
  const passedCount = cases.filter((c) => c.status === 'AC').length;
  const firstFail = cases.find((c) => c.status !== 'AC');
  const overallStatus = cases.length === 0 ? 'OK' : (firstFail ? firstFail.status : 'AC');
  return {
    ok: true,
    language: result.language,
    status: overallStatus,
    compiled: true,
    compileOutput: result.compileOutput,
    compileDurationMs: result.compileDurationMs,
    passedCount,
    totalCount: cases.length,
    cases,
  };
}
