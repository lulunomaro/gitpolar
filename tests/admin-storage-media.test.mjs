import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storagePanel } from '../admin/modules/view-storage.js';

test('linuxMajorMinor and inspectLinuxDevices handle NVMe/SATA partitions, concurrent mountinfo fuseblk, and RAID slaves', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'gitpolar-sysfs-'));
  let openedDb = null;
  t.after(async () => {
    try { openedDb?.close(); } catch {}
    await rm(scratch, { recursive: true, force: true });
  });

  process.env.DATA_DIR = join(scratch, 'unused-data');
  process.env.BULK_DATA_DIR = join(scratch, 'bulk');
  const { linuxMajorMinor, inspectLinuxDevices, scanStorage } = await import('../backend/admin.mjs');
  const { dataRoot, bulkRoot, lfsRoot, repoRoot, dbPath } = await import('../backend/config.mjs');
  openedDb = (await import('../backend/store.mjs')).db;

  assert.equal(linuxMajorMinor(66308), '259:4');
  assert.equal(linuxMajorMinor(2051), '8:3');
  assert.equal(linuxMajorMinor(2067), '8:19');
  // High major (> 4095) and high minor (> 255) glibc 64-bit dev_t encoding
  const highMajor = 0x12345n;
  const highMinor = 0x6789abn;
  const encodedDev = ((highMajor & 0xfffn) << 8n) | ((highMajor & ~0xfffn) << 32n) | (highMinor & 0xffn) | ((highMinor & 0xffffff00n) << 12n);
  assert.equal(linuxMajorMinor(encodedDev), `${Number(highMajor)}:${Number(highMinor)}`);

  const nvmeDisk = join(scratch, 'devices', 'nvme0', 'nvme0n1');
  const nvmePart = join(nvmeDisk, 'nvme0n1p4');
  const sdaDisk = join(scratch, 'devices', 'ata1', 'sda');
  const sdaPart = join(sdaDisk, 'sda3');
  const sdbDisk = join(scratch, 'devices', 'ata2', 'sdb');
  const mdSsd = join(scratch, 'devices', 'virtual', 'md0');
  const mdHybrid = join(scratch, 'devices', 'virtual', 'bcache0');

  await mkdir(join(nvmeDisk, 'queue'), { recursive: true });
  await mkdir(join(nvmeDisk, 'device'), { recursive: true });
  await mkdir(nvmePart, { recursive: true });
  await writeFile(join(nvmeDisk, 'queue', 'rotational'), '0\n');
  await writeFile(join(nvmeDisk, 'device', 'model'), 'YMTC PC300-512GB-B  \n');

  await mkdir(join(sdaDisk, 'queue'), { recursive: true });
  await mkdir(join(sdaDisk, 'device'), { recursive: true });
  await mkdir(sdaPart, { recursive: true });
  await writeFile(join(sdaDisk, 'queue', 'rotational'), '1\n');
  await writeFile(join(sdaDisk, 'device', 'model'), 'ST4000NM000A    \n');

  await mkdir(join(sdbDisk, 'queue'), { recursive: true });
  await writeFile(join(sdbDisk, 'queue', 'rotational'), '1\n');

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await mkdir(join(mdSsd, 'slaves'), { recursive: true });
  await mkdir(join(mdSsd, 'queue'), { recursive: true });
  await writeFile(join(mdSsd, 'queue', 'rotational'), '0\n');
  await symlink(nvmeDisk, join(mdSsd, 'slaves', 'nvme0n1'), linkType);

  await mkdir(join(mdHybrid, 'slaves'), { recursive: true });
  await mkdir(join(mdHybrid, 'queue'), { recursive: true });
  await writeFile(join(mdHybrid, 'queue', 'rotational'), '0\n');
  await symlink(nvmeDisk, join(mdHybrid, 'slaves', 'nvme0n1'), linkType);
  await symlink(sdaDisk, join(mdHybrid, 'slaves', 'sda'), linkType);

  const mountInfoPath = join(scratch, 'mountinfo');
  await writeFile(
    mountInfoPath,
    [
      '523 30 0:45 / /mnt/hdd\\0401 rw - fuseblk /dev/disk\\040a rw',
      '562 30 0:46 / /mnt/hdd2 rw - fuseblk /dev/diskb rw',
    ].join('\n'),
    'utf8'
  );

  const sysMap = new Map([
    ['259:4', nvmePart],
    ['8:3', sdaPart],
    ['8:16', sdbDisk],
    ['9:0', mdSsd],
    ['252:0', mdHybrid],
  ]);

  const detected = await inspectLinuxDevices(new Set([66308, 45, 46, 2304, 64512, 999999]), {
    mountInfoPath,
    resolveSysBlock: async majMin => sysMap.get(majMin) || null,
    statPath: async path => {
      if (path === '/dev/disk a') return { isBlockDevice: () => true, rdev: 2051 };
      if (path === '/dev/diskb') return { isBlockDevice: () => true, rdev: 2064 };
      return null;
    },
  });

  assert.deepEqual(detected.get(66308), { medium: 'ssd', model: 'YMTC PC300-512GB-B' });
  assert.deepEqual(detected.get(45), { medium: 'hdd', model: 'ST4000NM000A' });
  assert.deepEqual(detected.get(46), { medium: 'hdd', model: null });
  assert.deepEqual(detected.get(2304), { medium: 'ssd', model: 'YMTC PC300-512GB-B' });
  assert.equal(detected.has(64512), false, 'hybrid SSD+HDD bcache must stay unclassified');
  assert.equal(detected.has(999999), false);

  // Verify bind-mount deduplication (same dev:ino), sub-mount siteBytes completeness, and statfs failure resilience
  const bulkAlias = bulkRoot;
  const ssdAlias = dataRoot;
  const bindLfsOnBulk = lfsRoot;
  const bindLfsOnSsd = join(ssdAlias, 'lfs');
  const subMountDir = join(repoRoot, 'submount');
  const dirent = (name, kind) => ({
    name,
    isDirectory: () => kind === 'dir',
    isFile: () => kind === 'file',
    isSymbolicLink: () => false,
  });
  const fakeStats = new Map([
    [bulkAlias, { dev: 2051, ino: 10, size: 0, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }],
    [ssdAlias, { dev: 66308, ino: 20, size: 0, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }],
    [bindLfsOnBulk, { dev: 2051, ino: 74, size: 0, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }],
    [bindLfsOnSsd, { dev: 2051, ino: 74, size: 0, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }],
    [join(bindLfsOnBulk, 'obj1'), { dev: 2051, ino: 101, size: 1000, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }],
    [join(bindLfsOnSsd, 'obj1'), { dev: 2051, ino: 101, size: 1000, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }],
    [repoRoot, { dev: 2051, ino: 73, size: 0, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }],
    [subMountDir, { dev: 7777, ino: 1, size: 0, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }],
    [join(subMountDir, 'pack'), { dev: 7777, ino: 2, size: 250, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }],
    [dbPath, { dev: 66308, ino: 30, size: 500, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }],
  ]);
  const fakeTrees = new Map([
    [bulkAlias, [dirent('lfs', 'dir'), dirent('repositories', 'dir')]],
    [bindLfsOnBulk, [dirent('obj1', 'file')]],
    [repoRoot, [dirent('submount', 'dir')]],
    [subMountDir, [dirent('pack', 'file')]],
    [ssdAlias, [dirent('gitpolar.sqlite', 'file'), dirent('lfs', 'dir')]],
    [bindLfsOnSsd, [dirent('obj1', 'file')]],
  ]);

  const scanned = await scanStorage({
    rootsOverride: [bulkAlias, ssdAlias],
    pathsOverride: [
      ['随机库与鉴权', ssdAlias],
      ['LFS 原件', bindLfsOnBulk],
    ],
    lstatFn: async p => {
      const hit = fakeStats.get(p);
      if (!hit) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return hit;
    },
    statFn: async p => {
      const hit = fakeStats.get(p);
      if (!hit) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return hit;
    },
    readdirFn: async p => fakeTrees.get(p) || [],
    statfsFn: async p => {
      if (p === subMountDir) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return { bsize: 4096, blocks: 1000, bavail: 500 };
    },
    inspectDevices: async () => new Map([
      [66308, { medium: 'ssd', model: 'NVMe0' }],
      [2051, { medium: 'hdd', model: 'HDD0' }],
    ]),
  });

  assert.equal(scanned.storage.lfsBytes, 1000, 'bind-mounted LFS must be counted once as lfsBytes');
  assert.equal(scanned.storage.gitBytes, 250);
  assert.equal(scanned.storage.databaseBytes, 500);
  assert.equal(scanned.storage.totalBytes, 1750);
  assert.equal(scanned.storage.ssdBytes, 500);
  assert.equal(scanned.storage.hddBytes, 1000);
  assert.equal(scanned.storage.unknownMediumBytes, 250);
  const volumeSiteTotal = scanned.storage.volumes.reduce((sum, v) => sum + (v.siteBytes ?? 0), 0);
  assert.equal(volumeSiteTotal, scanned.storage.totalBytes, 'volume siteBytes must sum to totalBytes even with submounts and statfs errors');
});

test('admin overview accounts site storage across volumes without double counting', { timeout: 30000 }, async t => {
  const ssdDir = await mkdtemp(join(tmpdir(), 'gitpolar-admin-ssd-'));
  const hddDir = await mkdtemp(join(tmpdir(), 'gitpolar-admin-hdd-'));
  let child = null;
  let exited = null;
  t.after(async () => {
    if (child?.connected) {
      child.send('stop');
      await exited;
    }
    await rm(ssdDir, { recursive: true, force: true });
    await rm(hddDir, { recursive: true, force: true });
  });

  child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    execArgv: [],
    silent: true,
    windowsHide: true,
    env: {
      ...process.env,
      DATA_DIR: ssdDir,
      BULK_DATA_DIR: hddDir,
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
  });
  exited = once(child, 'exit');
  const origin = await once(child, 'message').then(([v]) => v);

  async function req(path, { method = 'GET', cookie, data, headers = {} } = {}) {
    const res = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(data ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: data ? JSON.stringify(data) : undefined,
    });
    return {
      status: res.status,
      cookie: res.headers.get('set-cookie')?.split(';')[0],
      value: res.headers.get('content-type')?.includes('application/json') ? await res.json() : await res.text(),
    };
  }

  const setup = await req('/api/setup', { method: 'POST', data: { username: 'admin', name: '管理员', password: 'admin-test-password' } });
  assert.equal(setup.status, 201);
  const cookie = setup.cookie;

  const tokenRes = await req('/api/tokens', { method: 'POST', cookie, data: { name: 'lfs-token' } });
  assert.equal(tokenRes.status, 201);
  const token = tokenRes.value.token;

  const repoRes = await req('/api/repos', { method: 'POST', cookie, data: { name: 'mech-cad' } });
  assert.equal(repoRes.status, 201);

  const payload = randomBytes(16384);
  const oid = createHash('sha256').update(payload).digest('hex');
  const batchRes = await fetch(`${origin}/polar-lab/mech-cad.git/info/lfs/objects/batch`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation: 'upload', objects: [{ oid, size: payload.length }] }),
  });
  assert.equal(batchRes.status, 200);
  const uploadHref = (await batchRes.json()).objects[0].actions.upload.href;
  const putRes = await fetch(uploadHref, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}` },
    body: payload,
  });
  assert.equal(putRes.status, 200);

  const overview = await req('/api/admin/overview?refresh=1', { cookie });
  assert.equal(overview.status, 200);
  const { storage } = overview.value;

  assert.equal(storage.lfsBytes, payload.length);
  assert.ok(storage.databaseBytes > 0);
  assert.ok(storage.gitBytes > 0);
  assert.equal(storage.ssdBytes + storage.hddBytes + storage.unknownMediumBytes, storage.totalBytes);
  assert.equal(
    storage.media.ssd.totalBytes,
    storage.media.ssd.gitBytes + storage.media.ssd.lfsBytes + storage.media.ssd.previewBytes + storage.media.ssd.databaseBytes + storage.media.ssd.otherBytes
  );
  assert.equal(
    storage.media.hdd.totalBytes,
    storage.media.hdd.gitBytes + storage.media.hdd.lfsBytes + storage.media.hdd.previewBytes + storage.media.hdd.databaseBytes + storage.media.hdd.otherBytes
  );
  assert.ok(Array.isArray(storage.volumes) && storage.volumes.length >= 1);
  const siteSumAcrossVolumes = storage.volumes.reduce((sum, v) => sum + (Number.isFinite(v.siteBytes) ? v.siteBytes : 0), 0);
  assert.equal(siteSumAcrossVolumes, storage.totalBytes);
});

test('admin storagePanel renders SSD/HDD breakdown, preview legend, unknown medium, and legacy disk fallback', async () => {
  const html = storagePanel({
    totalBytes: 44675000000,
    gitBytes: 41943040,
    lfsBytes: 44130798592,
    previewBytes: 451936256,
    databaseBytes: 14208720,
    otherBytes: 36113392,
    ssdBytes: 28626120,
    hddBytes: 44646373880,
    unknownMediumBytes: 0,
    media: {
      ssd: { totalBytes: 28626120, gitBytes: 0, lfsBytes: 0, previewBytes: 0, databaseBytes: 14208720, otherBytes: 14417400 },
      hdd: { totalBytes: 44646373880, gitBytes: 41943040, lfsBytes: 44130798592, previewBytes: 451936256, databaseBytes: 0, otherBytes: 21696000 },
    },
    volumes: [
      {
        labels: ['随机库与鉴权'],
        paths: ['/var/lib/gitpolar'],
        medium: 'ssd',
        model: 'YMTC PC300-512GB-B',
        siteBytes: 28626120,
        availableBytes: 119185342464,
        totalBytes: 161061273600,
      },
      {
        labels: ['顺序大文件存储', 'Git 仓库', 'LFS 原件', '采购附件与入库照片', '相册预览'],
        paths: ['/mnt/hdd1/gitpolar'],
        medium: 'hdd',
        model: 'ST4000NM000A',
        siteBytes: 44646373880,
        availableBytes: 3865470566400,
        totalBytes: 3972844748800,
      },
    ],
    warnings: [],
    scannedAt: '2026-12-05T07:15:00.000Z',
  });

  assert.match(html, /预览缓存<\/span><strong>431 MiB<\/strong>/);
  assert.match(html, /当前网站磁盘占用/);
  assert.match(html, /固态 \+ 机械分层/);
  assert.match(html, /固态硬盘 \(SSD\)<\/span><strong>27\.3 MiB<\/strong>/);
  assert.match(html, /机械硬盘 \(HDD\)<\/span><strong>41\.6 GiB<\/strong>/);
  assert.match(html, /SQLite 13\.6 MiB · 其他 13\.7 MiB/);
  assert.match(html, /LFS 41\.1 GiB · 预览 431 MiB · Git 40 MiB · 其他 20\.7 MiB/);
  assert.match(html, /SSD · YMTC PC300-512GB-B/);
  assert.match(html, /HDD · ST4000NM000A/);
  assert.match(html, /本站 <strong>27\.3 MiB<\/strong> · 可用/);
  assert.match(html, /本站 <strong>41\.6 GiB<\/strong> · 可用/);

  // Unidentified-only + legacy disk fallback
  const unknownHtml = storagePanel({
    totalBytes: 2048,
    gitBytes: 1024,
    lfsBytes: 0,
    previewBytes: 0,
    databaseBytes: 1024,
    otherBytes: 0,
    ssdBytes: 0,
    hddBytes: 0,
    unknownMediumBytes: 2048,
    media: {
      ssd: { totalBytes: 0, gitBytes: 0, lfsBytes: 0, previewBytes: 0, databaseBytes: 0, otherBytes: 0 },
      hdd: { totalBytes: 0, gitBytes: 0, lfsBytes: 0, previewBytes: 0, databaseBytes: 0, otherBytes: 0 },
    },
    disk: { availableBytes: 1048576, totalBytes: 2097152 },
    warnings: [],
    scannedAt: '2026-12-05T07:15:00.000Z',
  });
  assert.match(unknownHtml, /介质类型未识别/);
  assert.match(unknownHtml, /未识别介质<\/span><strong>2 KiB<\/strong>/);
  assert.match(unknownHtml, /数据目录所在卷<\/span><span>可用 <strong>1 MiB<\/strong> \/ 2 MiB<\/span>/);

  // Full ESM module graph link-time check + strict CSP / relative-import guard across admin/**/*.js
  const adminEntry = await import('../admin/admin.js');
  assert.equal(typeof adminEntry.start, 'function');
  assert.equal(typeof adminEntry.loadSection, 'function');

  const adminFiles = [
    '../admin/admin.js',
    '../admin/modules/state.js',
    '../admin/modules/format.js',
    '../admin/modules/dialog.js',
    '../admin/modules/combos.js',
    '../admin/modules/view-storage.js',
    '../admin/modules/view-duties.js',
    '../admin/modules/view-accounts.js',
    '../admin/modules/view-integrations.js',
  ];
  for (const rel of adminFiles) {
    const src = await readFile(new URL(rel, import.meta.url), 'utf8');
    assert.equal(/from\s+['"]\//.test(src), false, `${rel} must use relative ESM imports only`);
    assert.equal(/\sstyle\s*=/i.test(src), false, `${rel} must not contain inline style=`);
    assert.equal(/\.style\./.test(src), false, `${rel} must not mutate element.style.*`);
    assert.equal(/setAttribute\s*\(\s*['"]style['"]/i.test(src), false, `${rel} must not call setAttribute('style', ...)`);
  }
});
