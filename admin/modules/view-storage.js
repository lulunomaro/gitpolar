import {
  esc,
  icon,
  count,
  bytes,
  time,
  duration,
  label,
  panelHeader,
  detailRows,
  metric,
  commandLine,
} from './format.js';
import { state, getPage } from './state.js';

function barSegments(entries, minShare = 0) {
  const active = entries.filter(([, value]) => Number.isFinite(value) && value > 0);
  const total = active.reduce((sum, [, value]) => sum + value, 0);
  if (total <= 0) return '';
  const floor = active.length > 1 ? minShare : 0;
  const weighted = active.map(([key, value]) => [key, Math.max(floor, (value / total) * 100)]);
  const scale = weighted.reduce((sum, [, width]) => sum + width, 0);
  let start = 0;
  return weighted
    .map(([key, width]) => {
      const length = (width / scale) * 100;
      const rect = `<rect class="seg-${key}" x="${start}" y="0" width="${length}" height="1"/>`;
      start += length;
      return rect;
    })
    .join('');
}

function mediaBreakdownText(tier, emptyText) {
  if (!tier || !(tier.totalBytes > 0)) return emptyText;
  const primary = [
    ['LFS', tier.lfsBytes],
    ['预览', tier.previewBytes],
    ['Git', tier.gitBytes],
    ['SQLite', tier.databaseBytes],
  ]
    .filter(([, value]) => Number.isFinite(value) && value > 0)
    .sort((a, b) => b[1] - a[1]);
  if (Number.isFinite(tier.otherBytes) && tier.otherBytes > 0) primary.push(['其他', tier.otherBytes]);
  return primary.map(([name, value]) => `${name} ${bytes(value)}`).join(' · ');
}

function volumeTitle(v) {
  const labels = Array.isArray(v.labels) ? v.labels : [];
  const base =
    labels.length <= 3
      ? labels.join('、')
      : ['顺序大文件存储', '机械盘顺序存储'].includes(labels[0])
        ? `${labels[0]}（${labels.slice(1, 3).join('、')}等 ${labels.length - 1} 项）`
        : `${labels.slice(0, 3).join('、')}等 ${labels.length} 项`;
  const medium = v.medium === 'ssd' ? 'SSD' : v.medium === 'hdd' ? 'HDD' : '';
  const meta = [medium, v.model].filter(Boolean).join(' · ');
  return `<span>${esc(base)}${meta ? ` <small class="volume-meta">${esc(meta)}</small>` : ''}</span>`;
}

function volumeCapacityText(v) {
  const site = Number.isFinite(v.siteBytes) ? `本站 <strong>${bytes(v.siteBytes)}</strong>` : '';
  const cap =
    Number.isFinite(v.availableBytes) && Number.isFinite(v.totalBytes)
      ? `可用 <strong>${bytes(v.availableBytes)}</strong> / ${bytes(v.totalBytes)}`
      : site
        ? '容量未知'
        : '无法读取容量';
  return site ? `${site} · ${cap}` : cap;
}

export function storageMediaSection(storage) {
  if (!storage.media && !Number.isFinite(storage.ssdBytes) && !Number.isFinite(storage.hddBytes)) return '';
  const ssdBytes = Number.isFinite(storage.ssdBytes) ? storage.ssdBytes : 0;
  const hddBytes = Number.isFinite(storage.hddBytes) ? storage.hddBytes : 0;
  const unknownBytes = Number.isFinite(storage.unknownMediumBytes) ? storage.unknownMediumBytes : 0;
  const unidentifiedOnly = ssdBytes === 0 && hddBytes === 0 && unknownBytes > 0;
  const modeLabel = unidentifiedOnly
    ? '介质类型未识别'
    : unknownBytes > 0
      ? '含未识别介质'
      : ssdBytes > 0 && hddBytes > 0
        ? '固态 + 机械分层'
        : ssdBytes > 0
          ? '仅固态硬盘'
          : hddBytes > 0
            ? '仅机械硬盘'
            : '暂无数据';
  const segments = unidentifiedOnly
    ? barSegments([['other', unknownBytes]])
    : barSegments(
        [['ssd', ssdBytes], ['hdd', hddBytes], ...(unknownBytes > 0 ? [['other', unknownBytes]] : [])],
        1.4,
      );
  const cards = [
    [
      'ssd',
      '固态硬盘 (SSD)',
      unidentifiedOnly ? null : ssdBytes,
      unidentifiedOnly ? '当前环境未暴露物理盘介质' : mediaBreakdownText(storage.media?.ssd, '未占用固态盘'),
    ],
    [
      'hdd',
      '机械硬盘 (HDD)',
      unidentifiedOnly ? null : hddBytes,
      unidentifiedOnly ? '当前环境未暴露物理盘介质' : mediaBreakdownText(storage.media?.hdd, '未占用机械盘'),
    ],
    ...(unknownBytes > 0
      ? [
          [
            'other',
            '未识别介质',
            unknownBytes,
            unidentifiedOnly ? '未检测到物理盘旋转属性' : '虚拟卷或网络挂载目录',
          ],
        ]
      : []),
  ];
  return `<div class="storage-media">
    <div class="storage-subhead"><span>当前网站磁盘占用</span><span class="subtle">${esc(modeLabel)}</span></div>
    <svg class="usage-bar media-bar" viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true">${segments}</svg>
    <div class="storage-media-grid">${cards
      .map(
        ([key, name, value, detail]) => `<div class="storage-media-card">
      <div class="storage-media-top"><span><i class="swatch seg-${key}" aria-hidden="true"></i>${esc(name)}</span><strong>${value === null ? '—' : bytes(value)}</strong></div>
      <small class="media-breakdown">${esc(detail)}</small>
    </div>`,
      )
      .join('')}</div>
  </div>`;
}

export function storagePanel(storage) {
  const parts = [
    ['git', 'Git 仓库', storage.gitBytes],
    ['lfs', 'LFS 对象', storage.lfsBytes],
    ...(storage.previewBytes > 0 ? [['preview', '预览缓存', storage.previewBytes]] : []),
    ['sqlite', 'SQLite', storage.databaseBytes],
    ['other', '其他文件', storage.otherBytes],
  ];
  const segments = barSegments(parts.map(([key, , value]) => [key, value]));
  const warnings = storage.warnings || [];
  const volumeRows =
    Array.isArray(storage.volumes) && storage.volumes.length
      ? storage.volumes
          .map(
            (v) =>
              `<div class="volume-line" title="${esc([...(v.labels || []), ...(v.paths || [])].join(' · '))}">${volumeTitle(v)}<span>${volumeCapacityText(v)}</span></div>`,
          )
          .join('')
      : storage.disk && Number.isFinite(storage.disk.availableBytes) && Number.isFinite(storage.disk.totalBytes)
        ? `<div class="volume-line"><span>数据目录所在卷</span><span>可用 <strong>${bytes(storage.disk.availableBytes)}</strong> / ${bytes(storage.disk.totalBytes)}</span></div>`
        : '<p class="volume-line subtle">无法读取卷容量。</p>';
  return `<section class="panel">${panelHeader('storage', '存储用量')}
    <div class="storage-body"><div class="storage-total"><span>数据目录占用</span><strong>${bytes(storage.totalBytes)}</strong></div>
      <svg class="usage-bar" viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true">${segments}</svg>
      <ul class="storage-legend">${parts.map(([key, name, value]) => `<li><span><i class="swatch seg-${key}" aria-hidden="true"></i>${name}</span><strong>${bytes(value)}</strong></li>`).join('')}</ul>
      ${storageMediaSection(storage)}
      ${volumeRows}
      ${warnings.length ? `<div class="notice warning">${icon('warning')}<div><strong>存储扫描提示</strong><ul>${warnings.map((text) => `<li>${esc(text)}</li>`).join('')}</ul></div></div>` : ''}
    </div><div class="panel-foot">最近扫描 ${time(storage.scannedAt)}</div></section>`;
}

// Translate known service messages and preserve diagnostic details from other versions.
const diagnosticLabels = new Map([
  ['Repository creation', '仓库创建'],
  ['Storage scan', '存储扫描'],
  ['Git is unavailable.', '未检测到 Git。'],
  ['Install git-lfs in the NAS container.', '请在 NAS 容器内安装 Git LFS。'],
  ['GitHub login is configured.', '已配置 GitHub 登录。'],
  ['GitHub login is not configured; local accounts are available.', '可使用本地账号登录，GitHub 登录尚未配置。'],
  ['No failed repository creation records.', '仓库创建记录正常。'],
  ['Storage usage is partial; see storage warnings.', '用量统计存在缺项，可在实例概览查看扫描提示。'],
  ['Git, LFS and SQLite usage scanned.', '已扫描 Git、LFS 和 SQLite 文件。'],
]);

export function diagnosticText(text) {
  const failures = /^(\d+) repository creation record\(s\) need inspection\.$/.exec(text);
  return failures ? `${failures[1]} 条仓库创建记录需要检查。` : diagnosticLabels.get(text) || text;
}

export function renderOverview({ service, counts, storage, deployment, diagnostics }) {
  const page = getPage();
  if (!page) return;
  const metrics = [
    {
      symbol: 'repo',
      name: '仓库',
      value: counts.repositories,
      note: `${count(counts.readyRepositories)} 个就绪 · ${count(counts.errorRepositories)} 个异常`,
      target: 'repositories',
    },
    {
      symbol: 'people',
      name: '用户',
      value: counts.users,
      note: `${count(counts.contributors)} 位普通成员可贡献 · ${count(counts.pendingContributors)} 位登录后可贡献`,
      target: 'users',
    },
    {
      symbol: 'terminal',
      name: 'App 待同步',
      value: counts.unsyncedAppFeatures ?? 0,
      note: `${count(counts.pendingAppFeatures ?? 0)} 项未同步 · ${count(counts.inProgressAppFeatures ?? 0)} 项同步中`,
      target: 'app-sync',
    },
    {
      symbol: 'lock',
      name: '文件锁',
      value: counts.locks,
      note: `${count(counts.activeSessions)} 个会话 · ${count(counts.tokens)} 个令牌`,
      target: 'locks',
    },
  ];
  const flagged = diagnostics.filter((item) => item.status === 'warning');
  const checkSummary = flagged.length ? `${flagged.length} 项需关注` : `${diagnostics.length} 项通过`;
  const firstWarning = flagged[0];
  page.innerHTML = `<div class="metrics">${metrics.map(metric).join('')}</div>
    <section class="panel">
      ${panelHeader('people', '团队权限分布')}
      ${detailRows([
        ['管理员', count(counts.admins) + (counts.pendingAdmins ? `（含 ${count(counts.pendingAdmins)} 位待首次登录）` : '')],
        ['全局可写', count(counts.writers)],
        ['普通成员可贡献', count(counts.contributors)],
        ['登录后可贡献', count(counts.pendingContributors)],
        ['指定团队只读', count(counts.readers)],
        ...(counts.teamReaders ? [['团队只读（待匹配通讯录）', count(counts.teamReaders)]] : []),
        ['个人工作区', count(counts.personalOnly)],
        ['未绑定账号', count(counts.unlinked)],
      ])}</section>
    <div class="overview-columns">${storagePanel(storage)}
    <section class="panel">${panelHeader('server', '服务状态')}
      ${detailRows([
        ['服务', `<strong>${esc(service.name)}</strong> <code>${esc(service.version)}</code>`],
        ['运行时间', duration(service.uptimeSeconds)],
        ['Git', `<code>${esc(deployment.gitVersion || '未检测到')}</code>`],
        ['Git LFS', `<code>${esc(deployment.gitLfsVersion || '未检测到')}</code>`],
      ])}
      <div class="check-summary"><span class="check-symbol ${firstWarning ? 'warn' : ''}">${icon(firstWarning ? 'warning' : diagnostics.length ? 'check-circle' : 'info')}</span><div><strong>${diagnostics.length ? checkSummary : '暂无检查结果'}</strong>${firstWarning ? `<small>${esc(diagnosticText(firstWarning.title))}</small>` : ''}</div><a class="text-link" href="#deployment">查看诊断${icon('chevron-right')}</a></div>
    </section></div>`;
}

export function renderDeployment({ deployment: config, diagnostics, service, runtime: backendRuntime }) {
  const page = getPage();
  if (!page) return;
  const setting = (value) => `<code>${esc(value ?? '—')}</code>`;
  const settings = [
    ['服务地址 · APP_ORIGIN', setting(config.origin)],
    ['工作空间 · WORKSPACE_NAME', setting(config.namespace)],
    ['数据目录', setting(config.dataRoot)],
    ['仓库目录', setting(config.repositoryRoot)],
    ['LFS 目录', setting(config.lfsRoot)],
    ['SQLite 路径', setting(config.databasePath)],
    ['单个 LFS 对象上限', bytes(config.maxLfsBytes)],
    ['单次预览大小上限', bytes(config.maxPreviewBytes)],
    ...(state.strictFeishu
      ? [['登录方式', '仅限飞书']]
      : [
          ['GitHub 登录', label(config.githubConfigured ? '已配置' : '未配置', config.githubConfigured ? 'green' : '')],
          ['GitHub 回调地址', setting(config.githubCallbackUrl)],
        ]),
    ...(typeof config.feishuConfigured === 'boolean'
      ? [['飞书登录', label(config.feishuConfigured ? '已配置' : '未配置', config.feishuConfigured ? 'green' : '')]]
      : []),
    ...(config.feishuCallbackUrl ? [['飞书回调地址', setting(config.feishuCallbackUrl)]] : []),
  ];
  const runtime = [
    ['服务版本', setting(`${service.name} ${service.version}`)],
    ['Node.js', setting(service.nodeVersion)],
    ['系统平台', setting(service.platform)],
    ['运行时间', duration(service.uptimeSeconds)],
    ['Git', setting(config.gitVersion || '未检测到')],
    ['Git LFS', setting(config.gitLfsVersion || '未检测到')],
    ['运行构建', setting(backendRuntime?.build)],
    ['后端启动时间', backendRuntime?.startedAt ? time(backendRuntime.startedAt) : '未确认'],
    [
      '代码更新',
      label(
        backendRuntime?.unavailable
          ? '运行版本未确认'
          : backendRuntime?.updateAvailable
            ? '需要重启后端'
            : '已加载当前代码',
        backendRuntime?.unavailable || backendRuntime?.updateAvailable ? 'amber' : 'green',
      ),
    ],
  ];
  const runtimeWarning = backendRuntime?.legacy || backendRuntime?.updateAvailable;
  const runtimeCheck = runtimeWarning
    ? {
        status: 'warning',
        title: '后端需要重启',
        detail: '页面或后端源码已有更新，当前进程尚未加载。请在 NAS 重建容器；本机部署请停止旧进程后重新启动。',
      }
    : backendRuntime?.unavailable
      ? { status: 'warning', title: '运行版本未确认', detail: '暂时无法读取后端运行版本，请刷新诊断。' }
      : null;
  const checks = [...diagnostics, ...(runtimeCheck ? [runtimeCheck] : [])]
    .map(
      (item) => `<li class="diagnostic"><span class="check-symbol ${item.status === 'warning' ? 'warn' : ''}">${icon(item.status === 'warning' ? 'warning' : 'check-circle')}</span>
    <div><strong>${esc(diagnosticText(item.title))}</strong><p>${esc(diagnosticText(item.detail))}</p></div>${label(item.status === 'warning' ? '需关注' : '通过', item.status === 'warning' ? 'amber' : 'green')}</li>`,
    )
    .join('');
  page.innerHTML = `<div class="deploy-grid">
    <section class="panel">${panelHeader('gear', '生效配置')}${detailRows(settings)}</section>
    <div class="stack"><section class="panel">${panelHeader('server', '运行环境')}${detailRows(runtime)}</section>
    <section class="panel">${panelHeader('check-circle', '服务诊断')}${checks ? `<ul class="diagnostics">${checks}</ul>` : '<p class="panel-message">暂无诊断结果。</p>'}</section></div></div>
    <section class="panel runbook">${panelHeader('terminal', 'NAS 配置与备份')}
    <div class="runbook-grid"><div><h3>应用配置更改</h3>${commandLine('docker compose up -d --build gitpolar')}</div>
    <div><h3>备份数据目录</h3>${commandLine('docker compose stop gitpolar')}${commandLine('docker compose start gitpolar')}</div></div></section>`;
}
