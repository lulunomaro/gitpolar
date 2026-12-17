import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './categories.js' && context.parentURL?.includes('/procurement/')) {
      return nextResolve('../backend/procurement-categories.mjs', context);
    }
    return nextResolve(specifier, context);
  },
});

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function startFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-cnc-'));
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    silent: true,
    env: {
      ...process.env,
      DATA_DIR: directory,
      WORKSPACE_NAME: 'polar-lab',
      APP_ORIGIN_ALIASES: '',
      FEISHU_PERSONAL_WORKSPACES: 'false',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      FEISHU_WAREHOUSE_AUTO_SYNC: 'false',
      IMMICH_BASE_URL: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs = (logs + chunk).slice(-8192); });
  child.stdout.resume();
  const close = async () => {
    if (child.exitCode === null && child.connected) {
      const done = once(child, 'exit');
      child.send('stop');
      await done;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    const origin = await Promise.race([
      once(child, 'message').then(([url]) => url),
      once(child, 'exit').then(() => { throw new Error(logs); }),
    ]);
    const cookies = {};
    const users = {};
    const rawFetch = (who, path, { method = 'GET', headers = {}, body } = {}) => fetch(origin + path, {
      method,
      headers: {
        origin,
        ...(cookies[who] ? { cookie: cookies[who] } : {}),
        ...headers,
      },
      body,
    });
    const call = async (who, path, method = 'GET', data, status = 200) => {
      const res = await rawFetch(who, path, {
        method,
        headers: data !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: data !== undefined ? JSON.stringify(data) : undefined,
      });
      const text = await res.text();
      assert.equal(res.status, status, `${who} ${method} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
      return text ? JSON.parse(text) : null;
    };

    const password = 'cnc-test-password-123';
    const setup = await rawFetch(null, '/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', name: '管理员', password }),
    });
    assert.equal(setup.status, 201);
    cookies.admin = setup.headers.get('set-cookie').split(';')[0];
    users.admin = (await setup.json()).user;

    for (const [key, username, name, role] of [
      ['ctrlLead', 'ctrl_lead', '电控组长', 'writer'],
      ['ctrlMember', 'ctrl_member', '电控组员', 'writer'],
      ['ungrouped', 'ungrouped', '无分组新队员', 'reader'],
      ['buyer', 'buyer', '全队采购负责人', 'reader'],
      ['cncLead', 'cnc_lead', 'CNC负责人甲', 'reader'],
      ['cncBackup', 'cnc_backup', 'CNC负责人乙', 'reader'],
    ]) {
      const { user } = await call('admin', '/api/users', 'POST', { username, name, password, role }, 201);
      users[key] = user;
    }

    const db = new DatabaseSync(join(directory, 'gitpolar.sqlite'));
    try {
      db.prepare("INSERT OR IGNORE INTO pc_teams(id, name) VALUES('embedded', '电控组')").run();
    } finally {
      db.close();
    }

    for (const [key, user] of Object.entries(users)) {
      if (key === 'admin') continue;
      const login = await rawFetch(null, '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: user.username, password }),
      });
      assert.equal(login.status, 200);
      cookies[key] = login.headers.get('set-cookie').split(';')[0];
    }

    return { origin, directory, rawFetch, call, users, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test('CNC duty management, universal submission, 6-stage lifecycle, warehouse gate, and rejection notes', { timeout: 60000 }, async t => {
  const { call, rawFetch, users: u, close } = await startFixture();
  t.after(close);

  await t.test('1. Admin CNC duty assignment, user flags, and procurement CNC approver override', async () => {
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_leader', teamId: 'embedded', userId: u.ctrlLead.id });
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_member', teamId: 'embedded', userId: u.ctrlMember.id });
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_buyer', userId: u.buyer.id });

    // Non-admin cannot assign CNC duty
    await call('ctrlLead', '/api/admin/duties', 'POST', { action: 'add_cnc', userId: u.cncLead.id }, 403);

    // Admin adds CNC duty to cncLead
    const dutiesAfterAdd = await call('admin', '/api/admin/duties', 'POST', { action: 'add_cnc', userId: u.cncLead.id });
    assert.equal(dutiesAfterAdd.cncManagers.some(c => c.userId === u.cncLead.id), true);
    assert.equal(dutiesAfterAdd.unassigned.some(x => x.userId === u.cncLead.id), false, 'CNC manager should not appear in unassigned');

    // /api/admin/users exposes cncManager flag
    const adminUsers = await call('admin', '/api/admin/users');
    const cncUserRow = adminUsers.users.find(x => x.id === u.cncLead.id);
    assert.equal(Boolean(cncUserRow.cncManager), true);

    // Procurement meta reflects CNC manager duty
    const cncMeta = await call('cncLead', '/api/procurement/meta');
    assert.equal(cncMeta.cncManager, true);
    assert.equal(cncMeta.cncManagers.some(c => c.userId === u.cncLead.id), true);

    // Override CNC approvers in procurement settings, then reset back to admin duties
    await call('admin', '/api/procurement/approver-overrides', 'POST', {
      scope: 'cnc',
      action: 'set',
      userId: u.cncBackup.id,
    });
    assert.equal((await call('cncBackup', '/api/procurement/meta')).cncManager, true);
    assert.equal((await call('cncLead', '/api/procurement/meta')).cncManager, false);

    await call('admin', '/api/procurement/approver-overrides', 'POST', { scope: 'cnc', action: 'reset' });
    assert.equal((await call('cncLead', '/api/procurement/meta')).cncManager, true);
    assert.equal((await call('cncBackup', '/api/procurement/meta')).cncManager, false);
  });

  await t.test('2. Anyone (including non-mechanical & ungrouped member) can submit CNC; full 6-stage lifecycle & warehouse gate', async () => {
    // Non-mechanical member (ctrlMember) creates and submits a CNC request
    const created1 = await call('ctrlMember', '/api/procurement/requests', 'POST', {
      requestKind: 'cnc',
      title: '电控视觉云台安装板 CNC',
      notes: '铝合金 6061，需去毛刺',
      items: [
        { kind: 'standard', category: 'CNC', name: '云台安装板', spec: '厚 5mm，6061', quantity: 2, unit: '件', material: '铝合金 6061' },
      ],
    }, 201);
    assert.equal(created1.request.requestKind, 'cnc');
    assert.equal(created1.request.state, 'draft');
    const req1Id = created1.request.id;

    // Ungrouped member (no team in org_team_members) can ALSO submit CNC by selecting an approving team
    const created2 = await call('ungrouped', '/api/procurement/requests', 'POST', {
      requestKind: 'cnc',
      teamId: 'embedded',
      title: '新队员测试支架 CNC',
      submitImmediately: true,
      items: [
        { kind: 'standard', category: 'CNC', name: '测试支架', spec: '7075', quantity: 1, unit: '件', material: '铝合金 7075' },
      ],
    }, 201);
    assert.equal(created2.request.requestKind, 'cnc');
    assert.equal(created2.request.state, 'submitted');

    // Submit req1 -> submitted (组长批)
    const afterSubmit = await call('ctrlMember', `/api/procurement/requests/${req1Id}/actions`, 'POST', { action: 'submit' });
    assert.equal(afterSubmit.request.state, 'submitted');

    // Team lead sees it in inbox & approves -> approved (CNC负责人批)
    const leadInbox = await call('ctrlLead', '/api/procurement/inbox');
    assert.equal(leadInbox.requests.some(r => r.id === req1Id), true);
    const afterLeadApprove = await call('ctrlLead', `/api/procurement/requests/${req1Id}/actions`, 'POST', { action: 'approve', note: '尺寸确认无误' });
    assert.equal(afterLeadApprove.request.state, 'approved');

    // Role isolation: ordinary procurement chief CANNOT approve CNC request (neither chiefApprove nor cncApprove)
    await call('buyer', `/api/procurement/requests/${req1Id}/actions`, 'POST', { action: 'chiefApprove' }, 409);
    await call('buyer', `/api/procurement/requests/${req1Id}/actions`, 'POST', { action: 'cncApprove' }, 403);
    // CNC cannot be sent to Quanzhou quotes
    await call('buyer', '/api/procurement/quotes', 'POST', { itemIds: [afterLeadApprove.request.items[0].id] }, 409);

    // CNC manager sees req1 in inbox (state='approved') and approves -> ordered (加工中)
    const cncInbox1 = await call('cncLead', '/api/procurement/inbox');
    assert.equal(cncInbox1.requests.some(r => r.id === req1Id && r.state === 'approved'), true);
    const afterCncApprove = await call('cncLead', `/api/procurement/requests/${req1Id}/actions`, 'POST', { action: 'cncApprove', note: '已排机加工' });
    assert.equal(afterCncApprove.request.state, 'ordered');

    // While in 'ordered' (加工中), CNC MUST NOT appear in warehouse pending, and CANNOT register logistics parcels!
    const whDuringMachining = await call('admin', '/api/warehouse');
    assert.equal(whDuringMachining.pending.some(p => p.requestId === req1Id), false, 'CNC in machining must not appear in warehouse pending');
    await call('admin', `/api/procurement/requests/${req1Id}/parcels`, 'POST', { trackingNumber: 'SF123456' }, 409);

    // Progress overview classifies CNC 'ordered' as 'machining'
    const ovMachining = await call('cncLead', '/api/procurement/progress-overview?requestKind=cnc');
    assert.equal(ovMachining.stageCounts.machining, 1);
    assert.equal(ovMachining.requests.find(r => r.id === req1Id).flowStage, 'machining');

    // CNC manager still sees req1 in inbox while machining ('ordered')
    const cncInbox2 = await call('cncLead', '/api/procurement/inbox');
    assert.equal(cncInbox2.requests.some(r => r.id === req1Id && r.state === 'ordered'), true);

    // CNC manager completes processing -> received (待入库)
    const afterComplete = await call('cncLead', `/api/procurement/requests/${req1Id}/actions`, 'POST', { action: 'cncComplete', note: '加工完工，放检验台' });
    assert.equal(afterComplete.request.state, 'received');

    // Progress overview classifies CNC 'received' as 'pending_stock'
    const ovPendingStock = await call('cncLead', '/api/procurement/progress-overview?requestKind=cnc');
    assert.equal(ovPendingStock.stageCounts.pending_stock, 1);
    assert.equal(ovPendingStock.requests.find(r => r.id === req1Id).flowStage, 'pending_stock');

    // Warehouse pending NOW shows the completed CNC item with requestKind='cnc'
    const whReady = await call('admin', '/api/warehouse');
    const pendingItem = whReady.pending.find(p => p.requestId === req1Id);
    assert.ok(pendingItem, 'Completed CNC item must appear in warehouse pending');
    assert.equal(pendingItem.requestKind, 'cnc');

    // Stock-in with photo -> stocked (已入库)
    const receiveRes = await rawFetch('admin', `/api/warehouse/pending/${encodeURIComponent(pendingItem.id)}/receive?location=CNC-A1`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: TINY_PNG,
    });
    assert.equal(receiveRes.status, 201, await receiveRes.clone().text());

    const finalReq = (await call('ctrlMember', `/api/procurement/requests/${req1Id}`)).request;
    assert.equal(finalReq.state, 'stocked');
    const whAfterStock = await call('admin', '/api/warehouse');
    assert.equal(whAfterStock.pending.some(p => p.requestId === req1Id), false);
    assert.equal(whAfterStock.received.some(r => r.requestId === req1Id && r.requestKind === 'cnc'), true);
  });

  await t.test('3. Rejections require reason at all stages & leads/managers can add supplementary notes on rejected orders', async () => {
    // Create CNC request
    const created = await call('ctrlMember', '/api/procurement/requests', 'POST', {
      requestKind: 'cnc',
      title: '退回备注测试 CNC 单',
      submitImmediately: true,
      items: [
        { kind: 'standard', category: 'CNC', name: '测试法兰', spec: '外径 80mm', quantity: 2, unit: '件' },
        { kind: 'standard', category: 'CNC', name: '测试垫块', spec: '厚 10mm', quantity: 4, unit: '件' },
      ],
    }, 201);
    const reqId = created.request.id;

    // 3a. Team lead reject without note -> 400
    await call('ctrlLead', `/api/procurement/requests/${reqId}/actions`, 'POST', { action: 'reject', note: '' }, 400);
    // Team lead reject with note -> rejected
    const leadRejected = await call('ctrlLead', `/api/procurement/requests/${reqId}/actions`, 'POST', {
      action: 'reject',
      note: '法兰孔距需改成 60mm',
    });
    assert.equal(leadRejected.request.state, 'rejected');
    assert.equal(leadRejected.request.rejectionNotes.length, 1);
    assert.equal(leadRejected.request.rejectionNotes[0].note, '法兰孔距需改成 60mm');
    assert.equal(leadRejected.request.canAddRejectNote, true);

    // Applicant cannot add reject notes -> 403
    assert.equal((await call('ctrlMember', `/api/procurement/requests/${reqId}`)).request.canAddRejectNote, false);
    await call('ctrlMember', `/api/procurement/requests/${reqId}/actions`, 'POST', {
      action: 'addRejectNote',
      note: '我试图自己写退回备注',
    }, 403);

    // Team lead AND CNC manager can both supplement notes directly inside the rejected request
    const afterLeadNote = await call('ctrlLead', `/api/procurement/requests/${reqId}/actions`, 'POST', {
      action: 'addRejectNote',
      note: '顺便把倒角标注补上',
    });
    assert.equal(afterLeadNote.request.rejectionNotes.length, 2);
    assert.equal(afterLeadNote.request.rejectionNotes[1].action, 'reject_note');
    assert.equal(afterLeadNote.request.lastEventNote, '顺便把倒角标注补上');

    const afterCncNote = await call('cncLead', `/api/procurement/requests/${reqId}/actions`, 'POST', {
      action: 'addRejectNote',
      note: 'CNC 建议：内角 R>=3mm 方便立铣刀加工',
    });
    assert.equal(afterCncNote.request.rejectionNotes.length, 3);

    // Resubmit -> lead approves -> CNC manager rejects (requires note)
    await call('ctrlMember', `/api/procurement/requests/${reqId}/actions`, 'POST', { action: 'submit' });
    // Cannot addRejectNote while NOT in rejected state
    await call('ctrlLead', `/api/procurement/requests/${reqId}/actions`, 'POST', {
      action: 'addRejectNote',
      note: '非退回状态不可加备注',
    }, 409);
    await call('ctrlLead', `/api/procurement/requests/${reqId}/actions`, 'POST', { action: 'approve' });

    await call('cncLead', `/api/procurement/requests/${reqId}/actions`, 'POST', { action: 'cncReject', note: '   ' }, 400);
    const afterCncReject = await call('cncLead', `/api/procurement/requests/${reqId}/actions`, 'POST', {
      action: 'cncReject',
      note: '毛坯余量不够，请把厚度调到 12mm',
    });
    assert.equal(afterCncReject.request.state, 'rejected');
    assert.equal(afterCncReject.request.rejectionNotes.length, 1, 'New rejection cycle shows only latest round notes');
    assert.equal(afterCncReject.request.rejectionNotes[0].action, 'cncReject');

    // Resubmit -> lead approves -> CNC approves (加工中) -> CNC processing reject (requires note)
    await call('ctrlMember', `/api/procurement/requests/${reqId}/actions`, 'POST', { action: 'submit' });
    await call('ctrlLead', `/api/procurement/requests/${reqId}/actions`, 'POST', { action: 'approve' });
    await call('cncLead', `/api/procurement/requests/${reqId}/actions`, 'POST', { action: 'cncApprove' });

    // Single-item return on CNC in machining preserves request_kind='cnc' on revision child
    const itemToReturn = (await call('cncLead', `/api/procurement/requests/${reqId}`)).request.items[1];
    const singleRet = await call('cncLead', `/api/procurement/requests/${reqId}/actions`, 'POST', {
      action: 'returnItem',
      itemId: itemToReturn.id,
      reason: '垫块孔位超程，请拆图重提',
    });
    const revChild = (await call('ctrlMember', `/api/procurement/requests/${singleRet.itemReturn.revisionId}`)).request;
    assert.equal(revChild.requestKind, 'cnc');
    assert.equal(revChild.state, 'rejected');

    // Whole-order processing reject requires note
    await call('cncLead', `/api/procurement/requests/${reqId}/actions`, 'POST', { action: 'cncProcessingReject', note: '' }, 400);
    const afterProcReject = await call('cncLead', `/api/procurement/requests/${reqId}/actions`, 'POST', {
      action: 'cncProcessingReject',
      note: '上机装夹发现底面干涉，退回改结构',
    });
    assert.equal(afterProcReject.request.state, 'rejected');
    assert.equal(afterProcReject.request.rejectionNotes[0].action, 'cncProcessingReject');

    // Also verify ordinary procurement rejected order supports addRejectNote by buyer/lead
    const procReq = await call('ctrlMember', '/api/procurement/requests', 'POST', {
      title: '普通采购退回备注测试',
      submitImmediately: true,
      items: [{ kind: 'standard', category: '标准件', name: 'M3 螺母', quantity: 50, unit: '颗' }],
    }, 201);
    const procId = procReq.request.id;
    // CNC manager (not in team/chief) cannot even see or approve ordinary procurement; admin/buyer cannot run cncApprove on ordinary procurement
    await call('ctrlLead', `/api/procurement/requests/${procId}/actions`, 'POST', { action: 'approve' });
    await call('cncLead', `/api/procurement/requests/${procId}/actions`, 'POST', { action: 'cncApprove' }, 404);
    await call('cncLead', `/api/procurement/requests/${procId}/actions`, 'POST', { action: 'chiefApprove' }, 404);
    await call('buyer', `/api/procurement/requests/${procId}/actions`, 'POST', { action: 'cncApprove' }, 409);
    // Buyer rejects ordinary procurement & supplements a note
    await call('buyer', `/api/procurement/requests/${procId}/actions`, 'POST', { action: 'chiefReject', note: '请补充链接' });
    const procAfterNote = await call('buyer', `/api/procurement/requests/${procId}/actions`, 'POST', {
      action: 'addRejectNote',
      note: '优先选 304 不锈钢防松螺母',
    });
    assert.equal(procAfterNote.request.rejectionNotes.length, 2);
  });

  await t.test('4. Frontend CNC 6-step flow labels match exactly: 发起采购, 组长批, CNC负责人批, 加工中, 待入库, 已入库', async () => {
    const {
      CNC_FLOW_LABELS,
      describeItemProgress,
      renderBatchProgressCell,
      renderRequestTrackerBanner,
    } = await import('../procurement/progress.js');
    assert.deepEqual(CNC_FLOW_LABELS, ['发起采购', '组长批', 'CNC负责人批', '加工中', '待入库', '已入库']);

    const esc = v => String(v ?? '');
    const icon = () => '';
    const baseRow = {
      id: 'cnc-1',
      requestKind: 'cnc',
      title: '测试CNC单',
      applicantName: '张三',
      leads: ['电控组长'],
      cncManagerName: 'CNC负责人甲',
      activeItemCount: 1,
      stockedItemCount: 0,
      items: [{ id: 'i1', name: '底板', quantity: 1, unit: '件', requestKind: 'cnc' }],
      itemReceipts: {},
    };

    for (const [state, expectedHeadline, expectedStep] of [
      ['draft', '草稿待提交', 0],
      ['submitted', '待组长批', 1],
      ['approved', '待CNC负责人批', 2],
      ['ordered', '加工中', 3],
      ['received', '待入库', 4],
      ['stocked', '✓ 已入库', 6],
    ]) {
      const row = { ...baseRow, state, stockedItemCount: state === 'stocked' ? 1 : 0 };
      const desc = describeItemProgress(row.items[0], row);
      assert.equal(desc.isCnc, true);
      assert.equal(desc.headline, expectedHeadline);
      assert.equal(desc.stepIndex, expectedStep);

      const banner = renderRequestTrackerBanner(row, {}, { esc, icon });
      for (const label of CNC_FLOW_LABELS) {
        assert.ok(banner.includes(label), `Tracker banner for state=${state} must include "${label}"`);
      }
      const batchCell = renderBatchProgressCell(row, { esc });
      for (const label of CNC_FLOW_LABELS) {
        assert.ok(batchCell.includes(label), `Batch progress cell for state=${state} must include "${label}"`);
      }
    }
  });
});
