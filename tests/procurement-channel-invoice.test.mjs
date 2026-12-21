import { receivePhoto } from './warehouse-photo-fixture.mjs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, zipSync, strToU8 } from 'fflate';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './categories.js' && context.parentURL?.includes('/procurement/')) {
      return nextResolve('../backend/procurement-categories.mjs', context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  procurementChannelLabel,
  renderChannelApprovalCallout,
  renderChannelBadges,
  renderChannelPicker,
  renderRequestTrackerBanner,
} = await import('../procurement/progress.js');

const { buildNotificationCard } = await import('../backend/procurement-notify.mjs');

const samplePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAE0lEQVR4nGOUz3/NAANMcBY6BwA2TQF/LQ8p2QAAAABJRU5ErkJggg==',
  'base64'
);
const samplePdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'utf8');
const sampleXml = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><EInvoice><InvoiceNumber>24112000009988776655</InvoiceNumber></EInvoice>', 'utf8');
const sampleOfd = Buffer.from(zipSync({ 'OFD.xml': strToU8('<ofd:OFD Version="1.1"/>') }));

async function startFixture({ ssdDir, hddDir }) {
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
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
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  child.stdout.resume();
  const exited = once(child, 'exit');
  const origin = await Promise.race([
    once(child, 'message').then(([value]) => value),
    exited.then(() => { throw new Error(errors || 'fixture exited early'); }),
  ]);
  async function request(path, { method = 'GET', who, data, raw, headers = {} } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(who ? { Cookie: who.cookie } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: data !== undefined ? JSON.stringify(data) : raw,
    });
    return {
      status: response.status,
      headers: response.headers,
      value: response.headers.get('content-type')?.includes('application/json')
        ? await response.json()
        : Buffer.from(await response.arrayBuffer()),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  return {
    origin,
    request,
    pc: (path, options) => request('/api/procurement' + path, options),
    stop: async () => {
      if (child.connected) child.send('stop');
      await exited;
    },
  };
}

const ok = (result, status = 200) => {
  assert.equal(result.status, status, Buffer.isBuffer(result.value) ? result.value.toString('utf8') : JSON.stringify(result.value));
  return result.value;
};

test('UI helpers render procurement channels, leader callouts, invoice status, and Feishu card', () => {
  assert.equal(procurementChannelLabel('agency'), '走公司代理');
  assert.equal(procurementChannelLabel('public_account'), '走公账');
  assert.equal(procurementChannelLabel(''), '');

  const pickerHtml = renderChannelPicker({ value: 'public_account', esc: String });
  assert.match(pickerHtml, /走公司代理/);
  assert.match(pickerHtml, /走公账/);
  assert.match(pickerHtml, /value="public_account" checked/);

  const agencyBadge = renderChannelBadges({ requestKind: 'procurement', procurementChannel: 'agency', state: 'submitted' }, { esc: String });
  assert.match(agencyBadge, /走公司代理/);
  assert.doesNotMatch(agencyBadge, /发票/);

  const pubBeforeApproval = renderChannelBadges({ requestKind: 'procurement', procurementChannel: 'public_account', state: 'submitted', invoiceCount: 0 }, { esc: String });
  assert.match(pubBeforeApproval, /走公账/);
  assert.match(pubBeforeApproval, /需后补发票/);

  const pubPendingInv = renderChannelBadges({ requestKind: 'procurement', procurementChannel: 'public_account', state: 'ordered', invoiceCount: 0 }, { esc: String });
  assert.match(pubPendingInv, /走公账/);
  assert.match(pubPendingInv, /待补发票/);

  const pubDoneInv = renderChannelBadges({ requestKind: 'procurement', procurementChannel: 'public_account', state: 'stocked', invoiceCount: 2 }, { esc: String });
  assert.match(pubDoneInv, /走公账/);
  assert.match(pubDoneInv, /已传发票 2 份/);

  assert.equal(renderChannelBadges({ requestKind: 'cnc', procurementChannel: 'public_account', state: 'submitted' }, { esc: String }), '');

  const leadCalloutPublic = renderChannelApprovalCallout({ requestKind: 'procurement', procurementChannel: 'public_account', invoiceCount: 0 }, { esc: String });
  assert.match(leadCalloutPublic, /本单采购分支：走公账/);
  assert.match(leadCalloutPublic, /需后补发票/);

  const leadCalloutAgency = renderChannelApprovalCallout({ requestKind: 'procurement', procurementChannel: 'agency' }, { esc: String });
  assert.match(leadCalloutAgency, /本单采购分支：走公司代理/);

  const trackerPublic = renderRequestTrackerBanner({
    requestKind: 'procurement',
    procurementChannel: 'public_account',
    state: 'ordered',
    applicantName: '张三',
    teamName: '机械组',
    leads: ['组长甲'],
    chiefName: '采购总管',
    invoiceCount: 0,
    items: [{ id: 'i1' }],
    events: [],
  }, { chief: { name: '采购总管' } }, { esc: String, icon: () => '' });
  assert.match(trackerPublic, /走公账分支/);
  assert.match(trackerPublic, /待补发票/);
  assert.match(trackerPublic, /去上传发票/);

  const card = buildNotificationCard({
    requestId: 'req-1',
    requestKind: 'procurement',
    procurementChannel: 'public_account',
    title: '轴承公账采购',
    teamName: '机械组',
    applicantName: '张三',
    itemCount: 1,
    totalCents: 12000,
    unpricedCount: 0,
    items: [{ name: '深沟球轴承', category: '标准件', spec: '608ZZ', quantity: 10, unit: '个' }],
    roles: ['lead'],
    detailUrl: 'https://example.com/procurement/#request/req-1',
  });
  assert.match(card.header.title.content, /走公账/);
  assert.match(card.elements[0].text.content, /采购分支：走公账（审批后需提供发票）/);
});

test('procurement channels (agency vs public_account) and post-approval invoice lifecycle end-to-end', { timeout: 60000 }, async t => {
  const ssdDir = await mkdtemp(join(tmpdir(), 'gitpolar-ch-ssd-'));
  const hddDir = await mkdtemp(join(tmpdir(), 'gitpolar-ch-hdd-'));
  let activeServer = null;
  t.after(async () => {
    if (activeServer) await activeServer.stop();
    await rm(ssdDir, { recursive: true, force: true });
    await rm(hddDir, { recursive: true, force: true });
  });

  const server = (activeServer = await startFixture({ ssdDir, hddDir }));
  const password = 'channel-invoice-password';
  const setup = await server.request('/api/setup', { method: 'POST', data: { username: 'pm', name: '管理员', password } });
  const pm = { ...ok(setup, 201).user, cookie: setup.cookie };

  ok(await server.pc('/teams', { method: 'POST', who: pm, data: { id: 'hardware', name: '硬件组' } }), 201);

  async function createRoleUser(username, name, teamId, role) {
    const created = ok(await server.request('/api/users', { method: 'POST', who: pm, data: { username, name, role: 'writer', password } }), 201).user;
    const login = await server.request('/api/login', { method: 'POST', data: { username, password } });
    ok(login);
    const user = { ...created, cookie: login.cookie };
    if (teamId && role) {
      ok(await server.pc('/assignments', { method: 'PUT', who: pm, data: { userId: user.id, teamId, role } }));
    }
    return user;
  }

  const member = await createRoleUser('mech_member', '机械组员', 'mechanical', 'member');
  const otherMember = await createRoleUser('hw_member', '硬件组员', 'hardware', 'member');
  const lead = await createRoleUser('mech_lead', '机械组长', 'mechanical', 'lead');
  const chief = await createRoleUser('chief_buyer', '采购总负责人', null, null);
  const keeper = await createRoleUser('keeper1', '仓管员', 'mechanical', 'storekeeper');
  ok(await server.pc('/chief', { method: 'PUT', who: pm, data: { userId: chief.id } }));

  const stdItem = (name, price = 5000) => ({
    kind: 'standard',
    category: '标准件',
    name,
    spec: 'M5×20',
    quantity: 2,
    unit: '件',
    unitPriceCents: price,
  });

  let agencyReq, publicReq, pdfFileId, pngFileId, xmlFileId, ofdFileId, pdfInvoiceId;

  await t.test('creates, validates, edits, and submits agency and public_account branches through team leader', async () => {
    // Reject invalid procurementChannel
    assert.equal(
      (await server.pc('/requests', {
        method: 'POST',
        who: member,
        data: { title: '非法分支', teamId: 'mechanical', procurementChannel: 'cash_only', items: [stdItem('测试件')] },
      })).status,
      400
    );

    // Draft with empty procurementChannel can be saved, but cannot be submitted until a branch is chosen
    const blankDraft = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: { title: '未选分支草稿', teamId: 'mechanical', procurementChannel: '', items: [stdItem('待选分支螺钉')] },
    }), 201).request;
    assert.equal(blankDraft.procurementChannel, '');
    assert.equal(
      (await server.pc(`/requests/${blankDraft.id}/actions`, { method: 'POST', who: member, data: { action: 'submit' } })).status,
      400
    );
    // Can supply procurementChannel directly during submit
    const submittedBlank = ok(await server.pc(`/requests/${blankDraft.id}/actions`, {
      method: 'POST',
      who: member,
      data: { action: 'submit', procurementChannel: 'agency' },
    })).request;
    assert.equal(submittedBlank.state, 'submitted');
    assert.equal(submittedBlank.procurementChannel, 'agency');

    // Backward compat: omitting procurementChannel defaults to agency
    const defaultReq = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: { title: '默认代理单', teamId: 'mechanical', items: [stdItem('默认件')] },
    }), 201).request;
    assert.equal(defaultReq.procurementChannel, 'agency');

    // CNC request ignores procurementChannel and stores ''
    const cncReq = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: { requestKind: 'cnc', title: 'CNC加工单', teamId: 'mechanical', procurementChannel: 'public_account', items: [stdItem('CNC铝块')] },
    }), 201).request;
    assert.equal(cncReq.requestKind, 'cnc');
    assert.equal(cncReq.procurementChannel, '');

    // Create explicit agency request and public_account request
    agencyReq = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: { title: '公司代理紧固件', teamId: 'mechanical', procurementChannel: 'agency', items: [stdItem('内六角螺钉')] },
    }), 201).request;
    assert.equal(agencyReq.procurementChannel, 'agency');
    assert.equal(agencyReq.invoiceRequired, false);

    publicReq = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: { title: '公账精密轴承采购', teamId: 'mechanical', procurementChannel: 'agency', items: [stdItem('角接触轴承', 12000), stdItem('精密轴套', 8000)] },
    }), 201).request;
    // Edit draft to switch from agency -> public_account
    publicReq = ok(await server.pc(`/requests/${publicReq.id}`, {
      method: 'PATCH',
      who: member,
      data: { procurementChannel: 'public_account' },
    })).request;
    assert.equal(publicReq.procurementChannel, 'public_account');
    assert.equal(publicReq.invoiceRequired, true);

    // Submit both to team leader
    agencyReq = ok(await server.pc(`/requests/${agencyReq.id}/actions`, { method: 'POST', who: member, data: { action: 'submit' } })).request;
    publicReq = ok(await server.pc(`/requests/${publicReq.id}/actions`, { method: 'POST', who: member, data: { action: 'submit' } })).request;
    assert.equal(agencyReq.state, 'submitted');
    assert.equal(publicReq.state, 'submitted');

    // Team leader inbox clearly distinguishes both branches
    const inbox = ok(await server.pc('/inbox', { who: lead }));
    const inboxAgency = inbox.requests.find(r => r.id === agencyReq.id);
    const inboxPublic = inbox.requests.find(r => r.id === publicReq.id);
    assert.equal(inboxAgency?.procurementChannel, 'agency');
    assert.equal(inboxPublic?.procurementChannel, 'public_account');
    assert.equal(inboxPublic?.invoiceRequired, true);

    // Team leader in-app notifications display branch labels
    const notifRes = ok(await server.request('/api/notifications/list', { who: lead }));
    const leadNotifs = notifRes.items || [];
    assert.ok(leadNotifs.some(n => n.title.includes('走公司代理') && n.title.includes('公司代理紧固件')), 'leader notification should include 走公司代理');
    assert.ok(leadNotifs.some(n => n.title.includes('走公账') && n.title.includes('公账精密轴承采购')), 'leader notification should include 走公账');

    // Workbench & progress filters separate agency vs public_account
    const wbAgency = ok(await server.pc('/workbench?procurementChannel=agency', { who: lead }));
    assert.ok(wbAgency.requests.some(r => r.id === agencyReq.id));
    assert.ok(!wbAgency.requests.some(r => r.id === publicReq.id));
    const wbPublic = ok(await server.pc('/workbench?procurementChannel=public_account', { who: lead }));
    assert.ok(wbPublic.requests.some(r => r.id === publicReq.id));
    assert.ok(!wbPublic.requests.some(r => r.id === agencyReq.id));
    assert.equal(wbPublic.items.find(it => it.requestId === publicReq.id)?.procurementChannel, 'public_account');

    // Single-item return preserves procurementChannel on generated revision request
    const returned = ok(await server.pc(`/requests/${publicReq.id}/actions`, {
      method: 'POST',
      who: lead,
      data: { action: 'returnItem', itemId: publicReq.items[1].id, reason: '规格请补全内径' },
    }));
    const revDetail = ok(await server.pc(`/requests/${returned.itemReturn.revisionId}`, { who: member })).request;
    assert.equal(revDetail.procurementChannel, 'public_account');
    assert.equal(revDetail.state, 'rejected');
  });

  await t.test('validates invoice files, enforces post-approval and public_account rules, supports upload through stocked state', async () => {
    // Reject spoofed/unsupported invoice files
    assert.equal((await server.pc('/files?name=fake.pdf&kind=invoice', { method: 'POST', who: member, raw: Buffer.from('not a pdf document at all') })).status, 400);
    assert.equal((await server.pc('/files?name=bad.xml&kind=invoice', { method: 'POST', who: member, raw: Buffer.from('plain text without tags') })).status, 400);
    assert.equal((await server.pc('/files?name=evil.exe&kind=invoice', { method: 'POST', who: member, raw: Buffer.from('MZ123456') })).status, 400);
    assert.equal((await server.pc('/files?name=bad.ofd&kind=invoice', { method: 'POST', who: member, raw: Buffer.from('not-a-zip-ofd') })).status, 400);

    // Valid invoice uploads (PDF, PNG, XML, OFD)
    pdfFileId = ok(await server.pc('/files?name=bearing-invoice.pdf&kind=invoice', { method: 'POST', who: member, raw: samplePdf }), 201).file.id;
    pngFileId = ok(await server.pc('/files?name=paper-invoice.png&kind=invoice', { method: 'POST', who: member, raw: samplePng }), 201).file.id;
    xmlFileId = ok(await server.pc('/files?name=einvoice.xml&kind=invoice', { method: 'POST', who: chief, raw: sampleXml }), 201).file.id;
    ofdFileId = ok(await server.pc('/files?name=einvoice.ofd&kind=invoice', { method: 'POST', who: member, raw: sampleOfd }), 201).file.id;

    // Cannot attach invoice BEFORE team leader approval (still submitted)
    assert.equal(
      (await server.pc(`/requests/${publicReq.id}/invoices`, { method: 'POST', who: member, data: { fileId: pdfFileId } })).status,
      409
    );

    // Team leader approves both agency and public_account requests
    agencyReq = ok(await server.pc(`/requests/${agencyReq.id}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } })).request;
    publicReq = ok(await server.pc(`/requests/${publicReq.id}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } })).request;
    assert.equal(agencyReq.state, 'approved');
    assert.equal(publicReq.state, 'approved');

    // Agency branch cannot accept invoices even after approval
    assert.equal(
      (await server.pc(`/requests/${agencyReq.id}/invoices`, { method: 'POST', who: member, data: { fileId: pdfFileId } })).status,
      409
    );

    // Unrelated user in another team cannot attach invoice to publicReq
    const otherPdf = ok(await server.pc('/files?name=other.pdf&kind=invoice', { method: 'POST', who: otherMember, raw: samplePdf }), 201).file.id;
    assert.equal(
      (await server.pc(`/requests/${publicReq.id}/invoices`, { method: 'POST', who: otherMember, data: { fileId: otherPdf } })).status,
      404
    );

    // Before uploading any invoice, publicReq appears under invoice_pending
    const pendingWb = ok(await server.pc('/workbench?procurementChannel=invoice_pending', { who: lead }));
    assert.ok(pendingWb.requests.some(r => r.id === publicReq.id));
    assert.ok(!pendingWb.requests.some(r => r.id === agencyReq.id));

    const progBefore = ok(await server.pc('/progress-overview?procurementChannel=invoice_pending', { who: lead }));
    assert.ok(progBefore.requests.some(r => r.id === publicReq.id));
    assert.equal(progBefore.stageCounts.invoicePendingCount >= 1, true);

    // Chief approves publicReq -> ordered; warehouse stocks remaining active item -> stocked
    publicReq = ok(await server.pc(`/requests/${publicReq.id}/actions`, {
      method: 'POST',
      who: chief,
      data: { action: 'chiefApprove', orderReference: 'PO-PUB-001', supplier: '公账轴承厂' },
    })).request;
    assert.equal(publicReq.state, 'ordered');

    // Stock the active item via warehouse API (verify invoice upload still works AFTER stocked!)
    const activeItemId = publicReq.items[0].id;
    ok(await receivePhoto(server, keeper.cookie, activeItemId, 'A-01'), 201);
    publicReq = ok(await server.pc(`/requests/${publicReq.id}`, { who: member })).request;
    assert.equal(publicReq.state, 'stocked');
    assert.equal(publicReq.canManageInvoices, true);

    // Upload PDF + XML invoices AFTER request is already stocked (must NOT be blocked by frozen request triggers!)
    const addedPdf = ok(await server.pc(`/requests/${publicReq.id}/invoices`, {
      method: 'POST',
      who: member,
      data: { fileId: pdfFileId, invoiceNo: 'INV-2026-8888', amountCents: 24000, note: '专票第一联' },
    }), 201);
    pdfInvoiceId = addedPdf.invoice.id;
    assert.equal(addedPdf.request.invoiceCount, 1);
    assert.equal(addedPdf.request.invoiceTotalCents, 24000);

    const addedXml = ok(await server.pc(`/requests/${publicReq.id}/invoices`, {
      method: 'POST',
      who: chief,
      data: { fileId: xmlFileId, invoiceNo: '24112000009988776655', amountCents: 1000, note: '数电 XML 原件' },
    }), 201);
    assert.equal(addedXml.request.invoiceCount, 2);
    assert.equal(addedXml.request.invoiceTotalCents, 25000);

    // Also test OFD + PNG invoices on same request
    const addedOfd = ok(await server.pc(`/requests/${publicReq.id}/invoices`, {
      method: 'POST',
      who: member,
      data: { fileId: ofdFileId, note: 'OFD 版式文件' },
    }), 201);
    assert.equal(addedOfd.request.invoiceCount, 3);

    // Search by invoice number works in workbench
    const searchWb = ok(await server.pc('/workbench?q=INV-2026-8888', { who: lead }));
    assert.ok(searchWb.requests.some(r => r.id === publicReq.id));

    // Moves from invoice_pending -> invoice_uploaded
    const uploadedWb = ok(await server.pc('/workbench?procurementChannel=invoice_uploaded', { who: lead }));
    assert.ok(uploadedWb.requests.some(r => r.id === publicReq.id));
    const pendingAfter = ok(await server.pc('/workbench?procurementChannel=invoice_pending', { who: lead }));
    assert.ok(!pendingAfter.requests.some(r => r.id === publicReq.id));

    // Download headers & authorization
    const pdfInline = await server.pc(`/files/${pdfFileId}`, { who: lead });
    assert.equal(pdfInline.status, 200);
    assert.equal(pdfInline.headers.get('content-type'), 'application/pdf');
    assert.match(pdfInline.headers.get('content-disposition') || '', /^inline;/);
    assert.equal(pdfInline.headers.get('x-content-type-options'), 'nosniff');

    const pdfDownload = await server.pc(`/files/${pdfFileId}?download=1`, { who: chief });
    assert.equal(pdfDownload.status, 200);
    assert.match(pdfDownload.headers.get('content-disposition') || '', /^attachment;/);

    // XML MUST always be forced attachment + application/octet-stream (prevent XSS)
    const xmlDownload = await server.pc(`/files/${xmlFileId}`, { who: lead });
    assert.equal(xmlDownload.status, 200);
    assert.equal(xmlDownload.headers.get('content-type'), 'application/octet-stream');
    assert.match(xmlDownload.headers.get('content-disposition') || '', /^attachment;/);

    // Unrelated user cannot download invoice file
    assert.equal((await server.pc(`/files/${pdfFileId}`, { who: otherMember })).status, 404);

    // Export ZIP includes 采购分支, 公账发票 columns in BOM.csv AND invoice files under 公账发票/
    const zipRes = await server.pc('/export', { method: 'POST', who: lead, data: { itemIds: [activeItemId] } });
    assert.equal(zipRes.status, 200);
    const unzipped = unzipSync(new Uint8Array(zipRes.value));
    const bomCsv = Buffer.from(unzipped['BOM.csv']).toString('utf8');
    assert.match(bomCsv, /采购分支/);
    assert.match(bomCsv, /走公账/);
    assert.match(bomCsv, /已传 3 份/);
    const invoiceEntries = Object.keys(unzipped).filter(name => name.includes('/公账发票/'));
    assert.equal(invoiceEntries.length, 3, 'ZIP should bundle all 3 invoice files under 公账发票/');

    // Reports endpoint & Excel/Word export work with procurementChannel filter
    const rep = ok(await server.pc('/reports?procurementChannel=public_account', { who: lead }));
    assert.ok(rep.requests.some(r => r.id === publicReq.id));
    assert.equal((await server.pc('/reports/export?format=xlsx&procurementChannel=public_account', { who: lead })).status, 200);
    assert.equal((await server.pc('/reports/export?format=docx&procurementChannel=public_account', { who: lead })).status, 200);

    // Permission check on delete: member cannot delete chief's XML invoice, but chief/lead can; member CAN delete own PDF invoice
    assert.equal((await server.pc(`/requests/${publicReq.id}/invoices/${addedXml.invoice.id}`, { method: 'DELETE', who: member })).status, 403);

    const diskPdfPath = join(hddDir, 'procurement', 'files', pdfFileId);
    assert.equal(existsSync(diskPdfPath), true);
    const delRes = ok(await server.pc(`/requests/${publicReq.id}/invoices/${pdfInvoiceId}`, { method: 'DELETE', who: member }));
    assert.equal(delRes.deleted, true);
    assert.equal(delRes.request.invoiceCount, 2);
    assert.equal(existsSync(diskPdfPath), false, 'deleted orphan invoice file should be removed from disk');

    // Trash & permanent delete of a separate public_account request cleans up its invoice files from disk too
    const disposable = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: { title: '待清理公账单', teamId: 'mechanical', procurementChannel: 'public_account', items: [stdItem('临时配件')] },
    }), 201).request;
    ok(await server.pc(`/requests/${disposable.id}/actions`, { method: 'POST', who: member, data: { action: 'submit' } }));
    ok(await server.pc(`/requests/${disposable.id}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } }));
    ok(await server.pc(`/requests/${disposable.id}/invoices`, { method: 'POST', who: member, data: { fileId: pngFileId, note: '待清理发票' } }), 201);
    const diskPngPath = join(hddDir, 'procurement', 'files', pngFileId);
    assert.equal(existsSync(diskPngPath), true);
    ok(await server.pc(`/requests/${disposable.id}/trash`, { method: 'POST', who: member, data: { reason: '测试清理' } }));
    ok(await server.pc(`/trash/${disposable.id}`, { method: 'DELETE', who: member }));
    assert.equal(existsSync(diskPngPath), false, 'permanent delete of trashed request should remove invoice file from disk');
  });
});
