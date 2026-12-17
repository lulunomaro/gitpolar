import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000002010100d4b792e80000000049454e44ae426082',
  'hex',
);

// Minimal valid 1x1 GIF89a bytes
const TINY_GIF = Buffer.from(
  '47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b',
  'hex',
);

async function startFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-dev-issues-'));
  const bulkDir = join(dir, 'bulk-hdd');
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    execArgv: [],
    silent: true,
    windowsHide: true,
    env: {
      ...process.env,
      DATA_DIR: dir,
      BULK_DATA_DIR: bulkDir,
      WORKSPACE_NAME: 'polar-lab',
      APP_ORIGIN_ALIASES: '',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
  });
  let errors = '';
  child.stderr.on('data', (b) => { errors += b; });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.send('stop');
    else if (child.exitCode === null) child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const origin = await Promise.race([
    once(child, 'message').then(([v]) => v),
    exited.then(() => { throw new Error(errors || 'fixture exited early'); }),
  ]);

  const cookies = {};
  async function call(user, path, { method = 'GET', data, status = 200, headers = {} } = {}) {
    const res = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(user && cookies[user] ? { Cookie: cookies[user] } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    const text = await res.text();
    let value = text;
    try { value = JSON.parse(text); } catch {}
    assert.equal(res.status, status, `${method} ${path} expected ${status}, got ${res.status}: ${text}`);
    if (user && res.headers.has('set-cookie')) {
      cookies[user] = res.headers.get('set-cookie').split(';')[0];
    }
    return { status: res.status, headers: res.headers, value, text };
  }

  async function uploadScreenshot(user, bytes, fileName = 'capture.png', mime = 'image/png', status = 201) {
    const fd = new FormData();
    fd.append('file', new Blob([bytes], { type: mime }), fileName);
    const res = await fetch(`${origin}/api/dev-issues/images`, {
      method: 'POST',
      headers: {
        Origin: origin,
        ...(user && cookies[user] ? { Cookie: cookies[user] } : {}),
      },
      body: fd,
    });
    const text = await res.text();
    let value = text;
    try { value = JSON.parse(text); } catch {}
    assert.equal(res.status, status, `POST /api/dev-issues/images expected ${status}, got ${res.status}: ${text}`);
    return value;
  }

  return { dir, bulkDir, origin, call, uploadScreenshot, cookies };
}

test('development issues summary supports all member roles, per-group aggregation, screenshots, solutions, references, adoption, and CSV export', { timeout: 60000 }, async (t) => {
  const { dir, bulkDir, origin, call, uploadScreenshot } = await startFixture(t);
  const password = 'dev-issues-test-password';

  await call('admin', '/api/setup', {
    method: 'POST',
    data: { username: 'admin', name: '站长', password },
    status: 201,
  });

  for (const [username, name, role] of [
    ['elec_lead', '电控组长', 'writer'],
    ['elec_member', '电控组员', 'reader'],
    ['mech_member', '机械组员', 'reader'],
    ['personal_member', '飞书个人账号', 'reader'],
  ]) {
    await call('admin', '/api/users', {
      method: 'POST',
      data: { username, name, role, password },
      status: 201,
    });
    await call(username, '/api/login', {
      method: 'POST',
      data: { username, password },
    });
  }

  // Configure groups and personalOnly workspace in SQLite
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    const uid = (u) => db.prepare('SELECT id FROM users WHERE username = ?').get(u).id;
    const nowIso = new Date().toISOString();
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('embedded', '电控组');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('mechanical', '机械组');
    db.prepare('INSERT OR IGNORE INTO org_team_leaders(team_id, user_id, created_at) VALUES(?, ?, ?)')
      .run('embedded', uid('elec_lead'), nowIso);
    db.prepare('INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES(?, ?, ?)')
      .run('embedded', uid('elec_member'), nowIso);
    db.prepare('INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES(?, ?, ?)')
      .run('mechanical', uid('mech_member'), nowIso);
    db.prepare('INSERT INTO personal_workspaces(user_id, open_id, tenant_key, created_at) VALUES(?, ?, ?, ?)')
      .run(uid('personal_member'), 'ou_personal_dev_issue_1', 'tenant_dev_1', nowIso);
  } finally {
    db.close();
  }

  // 1. Static assets served with strict CSP & zero inline styles in HTML/JS templates
  for (const asset of ['/dev-issues/', '/dev-issues/app.js', '/dev-issues/styles.css', '/ui/navigation.js', '/ui/guide.js', '/ui/motion.js', '/ui/motion.css']) {
    const res = await fetch(origin + asset);
    assert.equal(res.status, 200, asset);
    const bodyText = await res.text();
    if (asset === '/dev-issues/') {
      const csp = res.headers.get('content-security-policy') || '';
      assert.match(csp, /style-src 'self'/);
      assert.match(csp, /img-src 'self' data: blob:/);
      assert.ok(bodyText.includes('data-ui-page="dev-issues"'));
      assert.ok(bodyText.includes('id="di-confirm-dialog"'));
      assert.ok(!/\sstyle\s*=/.test(bodyText), 'index.html must not contain inline style attributes');
    }
    if (asset === '/dev-issues/app.js') {
      assert.ok(!/\sstyle\s*=\s*["']/.test(bodyText), 'app.js templates must not emit inline style attributes under strict CSP');
      assert.ok(!/\bconfirm\(/.test(bodyText), 'app.js must use unified Primer dialog instead of native window.confirm');
      assert.ok(bodyText.includes('di-nav-tabs') && bodyText.includes('di-layout') && bodyText.includes('di-detail-grid'));
    }
    if (asset === '/ui/navigation.js') {
      assert.ok(bodyText.includes("['/dev-issues/', 'light-bulb', '开发问题汇总']"));
    }
    if (asset === '/ui/guide.js') {
      assert.ok(bodyText.includes("id: 'dev-issues'"));
    }
    if (asset === '/ui/motion.js') {
      assert.ok(bodyText.includes("['.di-nav-tabs', 'border']") && bodyText.includes("['.di-nav-list', 'before']"));
    }
    if (asset === '/ui/motion.css') {
      assert.ok(bodyText.includes('.di-nav-tabs') && bodyText.includes('.di-btn.primary'));
    }
  }

  // 2. Unauthenticated rejected & CSRF origin check enforced
  await call(null, '/api/dev-issues', { status: 401 });
  await call('elec_member', '/api/dev-issues', {
    method: 'POST',
    data: {
      groupName: '电控组',
      problemType: 'CAN通信',
      title: '跨站伪造测试',
    },
    headers: { Origin: 'https://evil.invalid' },
    status: 403,
  });

  // 3. Session capability & default group resolution for personalOnly and team members
  const personalSession = (await call('personal_member', '/api/session')).value;
  assert.equal(personalSession.user.personalOnly, true);
  assert.equal(personalSession.capabilities.devIssues, true);

  const elecInitHub = (await call('elec_member', '/api/dev-issues')).value;
  assert.equal(elecInitHub.user.defaultGroup, '电控组');
  assert.ok(elecInitHub.groups.includes('机械组'));
  assert.ok(elecInitHub.groups.includes('硬件组'));
  assert.ok(elecInitHub.groups.includes('电控组'));
  assert.ok(elecInitHub.groups.includes('算法组'));
  assert.ok(elecInitHub.groups.includes('宣运组'));
  assert.ok(elecInitHub.groups.includes('跨组通用'));

  // 4. Screenshot upload security: reject fake SVG/HTML disguised as PNG, accept real PNG/GIF onto BULK_DATA_DIR
  await uploadScreenshot(
    'elec_member',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>', 'utf8'),
    'evil.png',
    'image/png',
    400,
  );

  const uploadedPng = (await uploadScreenshot('elec_member', TINY_PNG, 'can_bus_wave.png')).image;
  assert.match(uploadedPng.id, /^[a-f0-9]{32}$/);
  assert.equal(uploadedPng.mimeType, 'image/png');

  const bulkFiles = await readdir(join(bulkDir, 'dev-issues'));
  assert.ok(bulkFiles.some((f) => f.startsWith(uploadedPng.id)), 'screenshot stored on BULK_DATA_DIR/dev-issues');

  // Verify served image headers & ETag 304 caching
  const imgGet = await call('personal_member', `/api/dev-issues/images/${uploadedPng.id}`);
  assert.equal(imgGet.headers.get('content-type'), 'image/png');
  assert.equal(imgGet.headers.get('content-security-policy'), "default-src 'none'");
  assert.equal(imgGet.headers.get('x-content-type-options'), 'nosniff');
  const etag = imgGet.headers.get('etag');
  assert.ok(etag);
  const img304 = await call('personal_member', `/api/dev-issues/images/${uploadedPng.id}`, {
    headers: { 'If-None-Match': etag },
    status: 304,
  });
  assert.equal(img304.status, 304);

  // Another user cannot steal elec_member's unattached draft image
  await call('mech_member', '/api/dev-issues', {
    method: 'POST',
    data: {
      groupName: '机械组',
      occurredAt: '2026-12-12T20:15',
      problemType: '结构干涉 / 装配公差',
      title: '测试盗用他人草稿图片',
      problemImageIds: [uploadedPng.id],
      resolved: false,
    },
    status: 403,
  });

  // 5. Validation: marking resolved without solution rejected; unsafe javascript: reference URL rejected
  await call('elec_member', '/api/dev-issues', {
    method: 'POST',
    data: {
      groupName: '电控组',
      occurredAt: '2026-12-12T21:30',
      problemType: '电机控制 / PID 振荡失控',
      title: '无解决方案却标已解决',
      resolved: true,
      solution: '',
    },
    status: 400,
  });

  await call('elec_member', '/api/dev-issues', {
    method: 'POST',
    data: {
      groupName: '电控组',
      occurredAt: '2026-12-12T21:30',
      problemType: '电机控制 / PID 振荡失控',
      title: '恶意链接测试',
      resolved: false,
      references: [{ title: 'XSS', url: 'javascript:alert(1)' }],
    },
    status: 400,
  });

  // 6. Reader member creates an unresolved电控组 issue with screenshot, reference, and @mention -> notifies group leader & mentioned user
  const issue1 = (await call('elec_member', '/api/dev-issues', {
    method: 'POST',
    data: {
      groupName: '电控组',
      occurredAt: '2026-12-12T21:45',
      problemType: 'CAN / 串口 / 裁判系统通信',
      title: 'FDCAN1 高频下发达妙 MIT 帧时偶发进入 Bus-Off',
      problemDetail: '1kHz 控制周期连续发送 4 个电机帧，约 3 分钟后出现掉线。请 @mech_member 一起核对底盘滑环线束。',
      problemImageIds: [uploadedPng.id],
      resolved: false,
      solution: '初步怀疑终端电阻重复并联导致阻抗为 30Ω。',
      references: [
        { title: 'STM32G4 RM0440 第 44.4 节 FDCAN 错误恢复', url: 'https://www.st.com/resource/en/reference_manual/rm0440.pdf' },
        { title: '站内固件说明', url: '/firmware/' },
        { title: '达妙 J4310 电机手册 V1.2 第 12 页', url: '' },
      ],
      referenceNote: '示波器采样点设置在滑环后端端子排。',
    },
    status: 201,
  })).value.issue;

  assert.equal(issue1.number, 1);
  assert.equal(issue1.groupName, '电控组');
  assert.equal(issue1.occurredAt, '2026-12-12 21:45');
  assert.equal(issue1.resolved, false);
  assert.equal(issue1.problemImages.length, 1);
  assert.equal(issue1.references.length, 3);

  // Verify group leader got notified of unresolved issue & mech_member got @mention notification
  const leadNotifs = (await call('elec_lead', '/api/notifications/list')).value.items;
  assert.ok(leadNotifs.some((n) => n.eventType === 'dev_issue_opened_unresolved' && n.linkUrl === '/dev-issues/#issue/1'));
  const mechNotifs = (await call('mech_member', '/api/notifications/list')).value.items;
  assert.ok(mechNotifs.some((n) => n.eventType === 'dev_issue_mention' && n.linkUrl === '/dev-issues/#issue/1'));

  // 7. personalOnly user creates a already-resolved issue in 机械组
  const mechImg = (await uploadScreenshot('personal_member', TINY_GIF, 'pitch_interference.gif', 'image/gif')).image;
  const issue2 = (await call('personal_member', '/api/dev-issues', {
    method: 'POST',
    data: {
      groupName: '机械组',
      occurredAt: '2026-12-13 10:20',
      problemType: '结构干涉 / 装配公差',
      title: '云台 Pitch 轴俯角 -22° 时拨弹管与侧护板干涉',
      problemDetail: '实车装配后下俯极限卡死。',
      problemImageIds: [mechImg.id],
      resolved: true,
      solution: '将侧护板内侧倒角加大 3.5mm，并改用沉头 M3×8 螺钉后全行程无干涉。',
      references: [{ title: '步兵云台总装 V2.3 图纸', url: '/#/repos' }],
    },
    status: 201,
  })).value.issue;
  assert.equal(issue2.number, 2);
  assert.equal(issue2.resolved, true);
  assert.ok(issue2.resolvedAt);

  // 8. Verify group summary stats & multi-dimensional filtering
  const allList = (await call('elec_member', '/api/dev-issues')).value;
  assert.equal(allList.globalCounts.total, 2);
  assert.equal(allList.globalCounts.resolved, 1);
  assert.equal(allList.globalCounts.unresolved, 1);
  const elecStat = allList.groupStats.find((g) => g.name === '电控组');
  const mechStat = allList.groupStats.find((g) => g.name === '机械组');
  assert.deepEqual(elecStat, { name: '电控组', total: 1, resolved: 0, unresolved: 1 });
  assert.deepEqual(mechStat, { name: '机械组', total: 1, resolved: 1, unresolved: 0 });

  const onlyMech = (await call('elec_member', `/api/dev-issues?group=${encodeURIComponent('机械组')}`)).value;
  assert.equal(onlyMech.total, 1);
  assert.equal(onlyMech.items[0].number, 2);

  const searchRm0440 = (await call('elec_member', '/api/dev-issues?q=RM0440')).value;
  assert.equal(searchRm0440.total, 1);
  assert.equal(searchRm0440.items[0].number, 1);

  // 9. Comment with screenshot & One-click Adopt Solution by group leader
  const commentImg = (await uploadScreenshot('mech_member', TINY_PNG, 'slip_ring_resistor.png')).image;
  const afterComment = (await call('mech_member', '/api/dev-issues/1/actions', {
    method: 'POST',
    data: {
      action: 'comment',
      body: '实测底盘与云台两端之外多焊了一颗 120Ω 电阻，拆掉分电板多余的 R14 后总线阻抗恢复 60Ω，连续跑 30 分钟零掉帧；同时在 FDCAN 初始化中开启 `AutoBusOff = ENABLE`。',
      imageIds: [commentImg.id],
    },
  })).value.issue;
  assert.equal(afterComment.commentCount, 1);
  assert.equal(afterComment.comments[0].images.length, 1);

  // Unrelated member (mech_member) cannot edit or adopt solution on 电控组 issue #1
  await call('mech_member', '/api/dev-issues/1', {
    method: 'PATCH',
    data: { title: '越权修改标题' },
    status: 403,
  });
  await call('mech_member', '/api/dev-issues/1/actions', {
    method: 'POST',
    data: { action: 'adopt_comment', commentId: afterComment.comments[0].id },
    status: 403,
  });

  // 电控组长 (elec_lead) adopts mech_member's comment as solution -> automatically marks resolved!
  const afterAdopt = (await call('elec_lead', '/api/dev-issues/1/actions', {
    method: 'POST',
    data: {
      action: 'adopt_comment',
      commentId: afterComment.comments[0].id,
      mode: 'append',
    },
  })).value.issue;
  assert.equal(afterAdopt.resolved, true);
  assert.match(afterAdopt.solution, /采纳自 机械组员 的排查方案/);
  assert.match(afterAdopt.solution, /AutoBusOff = ENABLE/);

  // Optimistic concurrency check on PATCH
  await call('elec_member', '/api/dev-issues/1', {
    method: 'PATCH',
    data: {
      title: '旧时间戳并发保存',
      expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
    },
    status: 409,
  });

  // 10. CSV Export check (UTF-8 BOM + formula injection protection + full fields)
  await call('elec_member', '/api/dev-issues', {
    method: 'POST',
    data: {
      groupName: '跨组通用',
      occurredAt: '2026-12-13 15:00',
      problemType: '开发环境 / Git 工具链配置',
      title: '=CMD|\' /C calc\'!A0',
      resolved: false,
    },
    status: 201,
  });
  const csvRes = await call('elec_member', '/api/dev-issues/export.csv');
  assert.match(csvRes.headers.get('content-type'), /text\/csv/);
  assert.ok(csvRes.text.includes('编号,组别,遇到时间,问题类型,什么问题（标题）'));
  assert.ok(csvRes.text.includes("'=CMD|"), 'CSV formula prefix safely neutralized');
  assert.ok(csvRes.text.includes('FDCAN1 高频下发达妙 MIT 帧时偶发进入 Bus-Off'));

  // 11. Delete issue #3 cleans up cleanly and preserves sequence numbering
  await call('elec_member', '/api/dev-issues/3', { method: 'DELETE' });
  await call('elec_member', '/api/dev-issues/3', { status: 404 });
});

test('transferDevIssuesOnClaim migrates authored and resolved dev issues when reserved Feishu member claims account', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'gitpolar-dev-claim-'));
  process.env.DATA_DIR = scratch;
  process.env.BULK_DATA_DIR = join(scratch, 'bulk');
  const { db, now } = await import('../backend/store.mjs');
  const { transferDevIssuesOnClaim } = await import('../backend/dev-issues.mjs');
  t.after(async () => {
    try { db.close(); } catch {}
    await rm(scratch, { recursive: true, force: true });
  });

  const at = now();
  const u1 = Number(db.prepare("INSERT INTO users(username, display_name, password_hash, role, created_at) VALUES('reserved_u', '预建队员', 'x', 'reader', ?)").run(at).lastInsertRowid);
  const u2 = Number(db.prepare("INSERT INTO users(username, display_name, password_hash, role, created_at) VALUES('target_u', '正式队员', 'x', 'writer', ?)").run(at).lastInsertRowid);

  const issueId = Number(db.prepare(`
    INSERT INTO dev_issues(
      number, group_name, author_id, occurred_at, problem_type,
      title, problem_detail, resolved, solution, resolved_at, resolved_by, created_at, updated_at
    ) VALUES(1, '电控组', ?, '2026-12-13 12:00', 'CAN通信', '测试迁移', '', 1, '已修复', ?, ?, ?, ?)
  `).run(u1, at, u1, at, at).lastInsertRowid);

  db.prepare(`
    INSERT INTO dev_issue_comments(issue_id, user_id, event, body, created_at)
    VALUES(?, ?, 'comment', '补充记录', ?)
  `).run(issueId, u1, at);

  transferDevIssuesOnClaim(u1, u2);
  db.prepare('DELETE FROM users WHERE id = ?').run(u1);

  const migrated = db.prepare('SELECT author_id AS authorId, resolved_by AS resolvedBy FROM dev_issues WHERE id = ?').get(issueId);
  assert.equal(migrated.authorId, u2);
  assert.equal(migrated.resolvedBy, u2);
  const migratedComment = db.prepare('SELECT user_id AS userId FROM dev_issue_comments WHERE issue_id = ?').get(issueId);
  assert.equal(migratedComment.userId, u2);
});
