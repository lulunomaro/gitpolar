import { activeLine } from '../procurement-quotes.mjs';
import { fail } from '../auth.mjs';
import { db, getUser, now } from '../store.mjs';
import { safeJsonParse } from '../core/json.mjs';
import {
  callCainiaoMcpTool,
  launchInteractiveLoginIfAvailable,
  readLoginScreenshot,
  resolveMcpRuntime,
} from '../cainiao-mcp-client.mjs';
import {
  closeWebQrSession,
  getActiveQrSummary,
  pollWebQrLogin,
  readSavedAuthMetaSync,
  startWebQrLogin,
} from '../cainiao-web-login.mjs';
import { logisticsStages, logisticsStageLabels } from './schema.mjs';
import { cleanText, normalizeMcpPackageInput } from './parser.mjs';
import { reconcileSyncedPackages } from './reconcile.mjs';
import { isAdminUser } from './queries.mjs';

// 进程内按浏览器配置目录互斥串行化，防止多来源或并发同步争用 Chromium Profile 锁
const activeFullSyncPromises = new Map();
const profileLocks = new Map();
const syncStateByUser = new Map();

function resolveSavedAuthMeta(cainiaoUser, runtime, managerIds) {
  if (cainiaoUser) {
    return readSavedAuthMetaSync(runtime.userDir);
  }
  for (const mid of managerIds) {
    const rt = resolveMcpRuntime({ id: mid }, { allowShared: true });
    const meta = readSavedAuthMetaSync(rt.userDir);
    if (meta.hasSavedSession) return meta;
  }
  return { hasSavedSession: false, lastAuthenticatedAt: null, lastProvider: null };
}

function queryMcpStatsForStatus(user, cainiaoUser) {
  // 统计口径仅计入已匹配站内采购单的可见快递包裹；无对应站内发起记录的包裹隐藏不计入业务展示数
  const matchedStats = db.prepare(`
    SELECT
      COUNT(DISTINCT p.id) AS matchedTotal,
      COUNT(DISTINCT CASE
        WHEN p.stage = 'arrived' AND r.state IN ('ordered', 'received') AND EXISTS (
          SELECT 1 FROM pc_items i
          WHERE i.request_id = r.id AND ${activeLine}
            AND NOT EXISTS (SELECT 1 FROM pc_stock_receipts sr WHERE sr.item_id = i.id)
            AND (
              NOT EXISTS (SELECT 1 FROM pc_parcel_items pi WHERE pi.parcel_id = p.id)
              OR EXISTS (SELECT 1 FROM pc_parcel_items pi WHERE pi.parcel_id = p.id AND pi.item_id = i.id)
            )
        ) THEN p.id
        ELSE NULL
      END) AS arrivedPending
    FROM pc_parcels p
    JOIN pc_requests r ON r.id = p.request_id
    WHERE r.trashed_at IS NULL AND r.request_kind <> 'cnc' AND r.state <> 'draft' AND p.mcp_package_id IS NOT NULL
  `).get();

  const rawStats = cainiaoUser
    ? db.prepare(`
        SELECT
          SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END) AS hiddenTotal,
          MAX(synced_at) AS lastSyncedAt
        FROM pc_mcp_packages WHERE owner_id = ?
      `).get(user.id)
    : db.prepare(`
        SELECT
          SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END) AS hiddenTotal,
          MAX(synced_at) AS lastSyncedAt
        FROM pc_mcp_packages WHERE owner_id IN (SELECT user_id FROM pc_cainiao_managers)
      `).get();

  return { matchedStats, rawStats };
}

export function createMcpSyncService({ isChief, isCainiaoManager, requireCainiaoManager, runTransaction }) {
  function ingestPackages(user, rawPackages) {
    requireCainiaoManager(user);
    if (!Array.isArray(rawPackages)) fail(400, 'packages 须为数组。');
    if (rawPackages.length > 5000) fail(400, '单次最多同步 5000 个包裹。');
    const syncedAt = now();
    const upsert = db.prepare(`INSERT INTO pc_mcp_packages(
      owner_id, id, source, order_id, tracking_number, carrier, title, seller,
      stage, pickup_code, pickup_station, last_event, events_json,
      item_titles_json, platform_item_ids_json, closed, hidden, updated_at, synced_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)
    ON CONFLICT(owner_id, id) DO UPDATE SET
      source=excluded.source,
      order_id=CASE WHEN excluded.order_id<>'' THEN excluded.order_id ELSE pc_mcp_packages.order_id END,
      tracking_number=CASE WHEN excluded.tracking_number<>'' THEN excluded.tracking_number ELSE pc_mcp_packages.tracking_number END,
      carrier=CASE WHEN excluded.carrier<>'' THEN excluded.carrier ELSE pc_mcp_packages.carrier END,
      title=CASE WHEN excluded.title<>'' THEN excluded.title ELSE pc_mcp_packages.title END,
      seller=CASE WHEN excluded.seller<>'' THEN excluded.seller ELSE pc_mcp_packages.seller END,
      stage=excluded.stage,
      pickup_code=CASE WHEN excluded.pickup_code<>'' THEN excluded.pickup_code ELSE pc_mcp_packages.pickup_code END,
      pickup_station=CASE WHEN excluded.pickup_station<>'' THEN excluded.pickup_station ELSE pc_mcp_packages.pickup_station END,
      last_event=CASE WHEN excluded.last_event<>'' THEN excluded.last_event ELSE pc_mcp_packages.last_event END,
      events_json=CASE WHEN excluded.events_json<>'[]' THEN excluded.events_json ELSE pc_mcp_packages.events_json END,
      item_titles_json=CASE WHEN excluded.item_titles_json<>'[]' THEN excluded.item_titles_json ELSE pc_mcp_packages.item_titles_json END,
      platform_item_ids_json=CASE WHEN excluded.platform_item_ids_json<>'[]' THEN excluded.platform_item_ids_json ELSE pc_mcp_packages.platform_item_ids_json END,
      closed=excluded.closed,
      updated_at=excluded.updated_at,
      synced_at=excluded.synced_at`);

    let ingested = 0;
    for (const raw of rawPackages) {
      const norm = normalizeMcpPackageInput(raw);
      if (!norm) continue;
      upsert.run(
        user.id, norm.id, norm.source, norm.orderId, norm.trackingNumber, norm.carrier,
        norm.title, norm.seller, norm.stage, norm.pickupCode, norm.pickupStation,
        norm.lastEvent, norm.eventsJson, norm.itemTitlesJson, norm.platformItemIdsJson,
        norm.closed, norm.updatedAt, syncedAt
      );
      ingested++;
    }
    const matchedParcels = reconcileSyncedPackages();
    const counts = db.prepare(`
      SELECT
        SUM(CASE WHEN hidden = 0 THEN 1 ELSE 0 END) AS visibleCount,
        SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END) AS hiddenCount
      FROM pc_mcp_packages WHERE owner_id = ?
    `).get(user.id);
    return {
      ingested,
      matchedParcels,
      visibleCount: Number(counts?.visibleCount || 0),
      hiddenCount: Number(counts?.hiddenCount || 0),
      syncedAt,
    };
  }

  function mcpStatus(user) {
    if (!isCainiaoManager(user) && !isChief(user) && !isAdminUser(user)) {
      fail(403, '只有菜鸟驿站负责人、采购负责人或管理员可以查看菜鸟同步连接状态。');
    }
    const cainiaoUser = isCainiaoManager(user);
    const runtime = resolveMcpRuntime(user, { allowShared: true });
    const managerIds = cainiaoUser
      ? [user.id]
      : db.prepare('SELECT user_id FROM pc_cainiao_managers ORDER BY created_at, user_id').all().map(r => r.user_id);
    const savedAuth = resolveSavedAuthMeta(cainiaoUser, runtime, managerIds);
    const { matchedStats, rawStats } = queryMcpStatsForStatus(user, cainiaoUser);

    const state = cainiaoUser
      ? (syncStateByUser.get(user.id) || null)
      : (managerIds.map(mid => syncStateByUser.get(mid)).find(Boolean) || null);
    const anySyncing = cainiaoUser
      ? activeFullSyncPromises.has(user.id) || profileLocks.has(runtime.userDir || `user:${user.id}`)
      : profileLocks.size > 0;

    return {
      configured: runtime.configured,
      transport: runtime.transport,
      canOperate: cainiaoUser && runtime.canOperate,
      canLogin: cainiaoUser,
      label: runtime.label,
      hasSavedSession: savedAuth.hasSavedSession,
      lastAuthenticatedAt: savedAuth.lastAuthenticatedAt,
      lastProvider: savedAuth.lastProvider,
      activeQrSession: cainiaoUser ? getActiveQrSummary(user.id) : null,
      syncInProgress: anySyncing,
      lastSyncError: state?.error || null,
      packageCount: Number(matchedStats?.matchedTotal || 0),
      arrivedCount: Number(matchedStats?.arrivedPending || 0),
      hiddenCount: Number(rawStats?.hiddenTotal || 0),
      lastSyncedAt: rawStats?.lastSyncedAt || state?.syncedAt || null,
    };
  }

  /**
   * 查询已从菜鸟同步并关联到站内采购单的快递信息（未匹配站内发起记录的包裹一律隐藏）：
   * - 发起人：仅见本人发起的采购快递
   * - 组长：见本组内（及本人发起）的采购快递
   * - 管理员与采购负责人：见全部已关联的采购快递
   */
  function listVisibleCainiaoPackages(user, params) {
    const stage = params.get('stage') || '';
    if (stage && !logisticsStages.includes(stage)) fail(400, '未知物流阶段。');
    const q = cleanText(params.get('q'), '搜索词', 200);
    const rawLimit = params.get('limit') ? Number(params.get('limit')) : 500;
    const rawOffset = params.get('offset') ? Number(params.get('offset')) : 0;
    const limit = Number.isSafeInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 1000 ? rawLimit : 500;
    const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

    // 先在 SQL 层完成严格角色权限过滤（发起人/本组组长/采购负责人/管理员），再稳定排序分页
    const rows = db.prepare(`
      SELECT
        p.id AS parcelId,
        p.request_id AS requestId,
        p.mcp_package_id AS mcpPackageId,
        COALESCE(m.source, 'cainiao') AS source,
        COALESCE(NULLIF(p.order_reference, ''), m.order_id, '') AS orderId,
        COALESCE(NULLIF(p.tracking_number, ''), m.tracking_number, '') AS trackingNumber,
        COALESCE(NULLIF(p.carrier, ''), m.carrier, '') AS carrier,
        COALESCE(NULLIF(p.title, ''), NULLIF(m.title, ''), r.title) AS title,
        COALESCE(NULLIF(p.supplier, ''), m.seller, '') AS seller,
        p.stage,
        p.pickup_code AS pickupCode,
        p.pickup_station AS pickupStation,
        p.last_event AS lastEvent,
        p.events_json AS eventsJson,
        p.updated_at AS updatedAt,
        COALESCE(m.synced_at, p.updated_at) AS syncedAt,
        r.title AS requestTitle,
        r.state AS requestState,
        r.team_id AS teamId,
        t.name AS teamName,
        r.applicant_id AS applicantId,
        COALESCE(NULLIF(u.display_name, ''), u.username) AS applicantName
      FROM pc_parcels p
      JOIN pc_requests r ON r.id = p.request_id
      JOIN pc_teams t ON t.id = r.team_id
      JOIN users u ON u.id = r.applicant_id
      LEFT JOIN pc_mcp_packages m ON m.owner_id = p.mcp_owner_id AND m.id = p.mcp_package_id
      WHERE r.trashed_at IS NULL AND r.state <> 'draft'
        AND (
          r.applicant_id = $uid
          OR $pm = 1
          OR $chief = 1
          OR $cainiao = 1
          OR EXISTS (
            SELECT 1 FROM pc_effective_team_leads la
            WHERE la.user_id = $uid AND la.team_id = r.team_id
          )
        )
        AND (p.mcp_package_id IS NOT NULL OR p.tracking_number <> '' OR p.pickup_code <> '')
        AND (m.hidden IS NULL OR m.hidden = 0)
        AND ($stage = '' OR p.stage = $stage)
        AND (
          $q = ''
          OR instr(lower(p.title), lower($q))
          OR instr(lower(r.title), lower($q))
          OR instr(lower(p.tracking_number), lower($q))
          OR instr(lower(p.order_reference), lower($q))
          OR instr(lower(p.pickup_code), lower($q))
          OR instr(lower(p.pickup_station), lower($q))
          OR instr(lower(p.supplier), lower($q))
          OR instr(lower(u.display_name), lower($q))
          OR instr(lower(u.username), lower($q))
          OR instr(lower(t.name), lower($q))
        )
      ORDER BY p.updated_at DESC, p.created_at DESC, p.rowid DESC
      LIMIT $limit OFFSET $offset
    `).all({
      $uid: user.id,
      $pm: Number(isAdminUser(user)),
      $chief: Number(isChief(user)),
      $cainiao: Number(isCainiaoManager(user)),
      $stage: stage,
      $q: q,
      $limit: limit,
      $offset: offset,
    });

    return {
      packages: rows.map(r => ({
        id: r.mcpPackageId || r.parcelId,
        parcelId: r.parcelId,
        requestId: r.requestId,
        requestTitle: r.requestTitle,
        requestState: r.requestState,
        teamId: r.teamId,
        teamName: r.teamName,
        applicantId: r.applicantId,
        applicantName: r.applicantName,
        source: r.source,
        orderId: r.orderId,
        trackingNumber: r.trackingNumber,
        carrier: r.carrier,
        title: r.title,
        seller: r.seller,
        stage: r.stage,
        stageLabel: logisticsStageLabels[r.stage] || r.stage,
        pickupCode: r.pickupCode,
        pickupStation: r.pickupStation,
        lastEvent: r.lastEvent,
        events: (() => {
          const parsed = safeJsonParse(r.eventsJson, [], 'pc_parcels.events_json');
          return Array.isArray(parsed) ? parsed : [];
        })(),
        updatedAt: r.updatedAt,
        syncedAt: r.syncedAt,
      })),
    };
  }

  async function executeMcpSyncWork(user, source, txRunner) {
    const allowShared = true;
    await closeWebQrSession(user.id);
    const syncRes = await callCainiaoMcpTool(user, 'sync_packages', source ? { source } : {}, { allowShared, timeoutMs: 120_000 });
    const providers = Array.isArray(syncRes?.providers) ? syncRes.providers : [];
    const warnings = providers.flatMap(p => Array.isArray(p?.warnings) ? p.warnings : []).filter(Boolean);
    const freshSyncedCount = Number(syncRes?.syncedPackageCount || 0);
    const browserCaptureAttempted = providers.length > 0;
    const captureCompletelyEmptyWithWarnings = browserCaptureAttempted && freshSyncedCount === 0 && warnings.length > 0;

    const commitFn = txRunner || (fn => fn());
    if (captureCompletelyEmptyWithWarnings) {
      // 实时抓取全部未返回包裹且存在登录过期等告警时，不虚刷旧缓存的 synced_at，仅对账既有缓存并上报告警
      const matchedParcels = commitFn(() => reconcileSyncedPackages());
      const counts = db.prepare(`
        SELECT
          SUM(CASE WHEN hidden = 0 THEN 1 ELSE 0 END) AS visibleCount,
          SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END) AS hiddenCount,
          MAX(synced_at) AS lastSyncedAt
        FROM pc_mcp_packages WHERE owner_id = ?
      `).get(user.id);
      syncStateByUser.set(user.id, { syncedAt: counts?.lastSyncedAt || null, error: warnings[0] });
      return {
        ingested: 0,
        freshSyncedCount: 0,
        matchedParcels,
        visibleCount: Number(counts?.visibleCount || 0),
        hiddenCount: Number(counts?.hiddenCount || 0),
        syncedAt: counts?.lastSyncedAt || null,
        providers,
        warnings,
      };
    }

    const listRes = await callCainiaoMcpTool(user, 'get_my_packages', { ...(source ? { source } : {}), includeDelivered: true }, { allowShared, timeoutMs: 30_000 });
    const packages = Array.isArray(listRes?.packages) ? listRes.packages : Array.isArray(syncRes?.packages) ? syncRes.packages : [];
    const saved = commitFn(() => ingestPackages(user, packages));
    syncStateByUser.set(user.id, { syncedAt: saved.syncedAt, error: warnings[0] || null });
    return {
      ...saved,
      freshSyncedCount: freshSyncedCount || saved.ingested,
      providers,
      warnings,
    };
  }

  async function runSerializedMcpSync(user, input = {}, txRunner = runTransaction) {
    if (!user?.id || !isCainiaoManager(user)) {
      fail(403, '只有已任命的菜鸟驿站负责人可以触发菜鸟包裹同步。');
    }
    const source = input?.source && ['cainiao', 'taobao', 'jd'].includes(input.source) ? input.source : undefined;
    if (!source && activeFullSyncPromises.has(user.id)) {
      return activeFullSyncPromises.get(user.id);
    }

    const runtime = resolveMcpRuntime(user, { allowShared: true });
    const lockKey = runtime.userDir || `user:${user.id}`;
    const prevLock = profileLocks.get(lockKey) || Promise.resolve();

    const execute = (async () => {
      await prevLock.catch(() => {});
      try {
        return await executeMcpSyncWork(user, source, txRunner);
      } catch (err) {
        const lastRow = db.prepare('SELECT MAX(synced_at) AS lastAt FROM pc_mcp_packages WHERE owner_id=?').get(user.id);
        syncStateByUser.set(user.id, { syncedAt: lastRow?.lastAt || null, error: err.message || '同步失败' });
        throw err;
      }
    })();

    profileLocks.set(lockKey, execute);
    execute.finally(() => {
      if (profileLocks.get(lockKey) === execute) {
        profileLocks.delete(lockKey);
      }
    }).catch(() => {});

    if (!source) {
      activeFullSyncPromises.set(user.id, execute);
      execute.finally(() => {
        if (activeFullSyncPromises.get(user.id) === execute) {
          activeFullSyncPromises.delete(user.id);
        }
      }).catch(() => {});
    }
    return execute;
  }

  function triggerBackgroundSyncForUserId(userId) {
    // 自动化模拟二维码单测中由测试按需验证同步返回，避免子进程退出时仍有未结后台任务
    if (process.env.CAINIAO_QR_TEST_MOCK === '1' && process.env.CAINIAO_QR_TEST_AUTO_SYNC !== '1') {
      return;
    }
    const user = getUser(userId);
    if (!user || !isCainiaoManager(user)) return;
    const runtime = resolveMcpRuntime(user, { allowShared: true });
    if (!runtime.configured) return;
    runSerializedMcpSync(user, {}, runTransaction).catch(() => {});
  }

  async function triggerMcpLogin(user, input) {
    requireCainiaoManager(user);
    const provider = ['cainiao', 'taobao', 'jd'].includes(input?.provider) ? input.provider : 'cainiao';
    const allowShared = true;
    const runtime = resolveMcpRuntime(user, { allowShared });
    if (runtime.configured && !runtime.canOperate) {
      fail(403, '当前共享菜鸟 MCP 通道仅限菜鸟驿站负责人触发登录。');
    }
    const launchedDesktop = await launchInteractiveLoginIfAvailable(runtime, provider);
    if (launchedDesktop) {
      const urls = {
        cainiao: 'https://page.cainiao.com/guoguo/app-myexpress-taobao/index.html',
        taobao: 'https://login.taobao.com/member/login.jhtml',
        jd: 'https://passport.jd.com/new/login.aspx',
      };
      return {
        provider,
        interactiveWindow: true,
        loginUrl: urls[provider],
        message: '已在本机打开可见 Chrome 登录窗口，请用手机淘宝或菜鸟扫码完成登录，完成后关闭该窗口即可自动或点击同步全部包裹。',
        qrDataUrl: null,
      };
    }

    if (runtime.bundled && runtime.userDir) {
      return startWebQrLogin(user.id, runtime, provider, {
        onAuthenticated: uid => triggerBackgroundSyncForUserId(uid),
      });
    }

    const toolName = provider === 'taobao' ? 'login_taobao' : provider === 'jd' ? 'login_jd' : 'login_cainiao';
    const res = await callCainiaoMcpTool(user, toolName, {}, { allowShared, timeoutMs: 45_000 });
    const qrDataUrl = runtime.userDir ? await readLoginScreenshot(res?.screenshotPath, runtime.userDir) : null;
    return {
      provider,
      interactiveWindow: false,
      loginUrl: res?.loginUrl || '',
      message: res?.message || '请使用淘宝或菜鸟 App 扫码登录菜鸟驿站账号；授权后系统将自动全量同步并匹配采购包裹。',
      qrDataUrl,
    };
  }

  async function startQrSession(user, input) {
    requireCainiaoManager(user);
    const provider = ['cainiao', 'taobao', 'jd'].includes(input?.provider) ? input.provider : 'cainiao';
    const runtime = resolveMcpRuntime(user, { allowShared: true });
    if (!runtime.configured) {
      fail(503, '服务器尚未就绪内置菜鸟 MCP 运行时。');
    }
    return startWebQrLogin(user.id, runtime, provider, {
      onAuthenticated: uid => triggerBackgroundSyncForUserId(uid),
    });
  }

  async function pollQrSession(user) {
    requireCainiaoManager(user);
    return pollWebQrLogin(user.id, { consumeRecent: true });
  }

  async function cancelQrSession(user) {
    requireCainiaoManager(user);
    const closed = await closeWebQrSession(user.id);
    return { closed };
  }

  async function syncFromMcp(user, input, runTx) {
    requireCainiaoManager(user);
    return runSerializedMcpSync(user, input, runTx || runTransaction);
  }

  function maybeAutoSyncOnVisit(user) {
    if (process.env.NODE_ENV === 'test' || process.env.CAINIAO_QR_TEST_MOCK === '1') return;
    if (!user?.id || !isCainiaoManager(user) || activeFullSyncPromises.has(user.id)) return;
    const runtime = resolveMcpRuntime(user, { allowShared: true });
    if (!runtime.configured || !runtime.userDir) return;
    const lockKey = runtime.userDir || `user:${user.id}`;
    if (profileLocks.has(lockKey) || getActiveQrSummary(user.id)) return;
    const savedAuth = readSavedAuthMetaSync(runtime.userDir);
    if (!savedAuth.hasSavedSession) return;
    const lastRow = db.prepare('SELECT MAX(synced_at) AS lastAt FROM pc_mcp_packages WHERE owner_id=?').get(user.id);
    const lastMs = lastRow?.lastAt ? Date.parse(lastRow.lastAt) : 0;
    const recentAttemptMs = syncStateByUser.get(user.id)?.syncedAt ? Date.parse(syncStateByUser.get(user.id).syncedAt) : 0;
    const latestActivity = Math.max(lastMs || 0, recentAttemptMs || 0);
    // 距离上次自动/手动同步超过 5 分钟时，菜鸟驿站负责人访问工作区自动静默刷新全量包裹
    if (!latestActivity || Date.now() - latestActivity >= 5 * 60_000) {
      runSerializedMcpSync(user, {}, runTransaction).catch(() => {});
    }
  }

  function startBackgroundAutoSyncLoop() {
    if (process.env.NODE_ENV === 'test' && process.env.CAINIAO_AUTO_SYNC !== 'true') {
      return () => {};
    }
    const intervalMs = Math.max(60_000, Number(process.env.CAINIAO_AUTO_SYNC_INTERVAL_MS || 10 * 60_000));
    const timer = setInterval(() => {
      try {
        const hasActiveReqs = db.prepare("SELECT 1 FROM pc_requests WHERE trashed_at IS NULL AND state IN ('submitted','approved','ordered','received') LIMIT 1").get();
        if (!hasActiveReqs) return;
        const managers = db.prepare('SELECT user_id FROM pc_cainiao_managers ORDER BY user_id').all();
        for (const { user_id: mid } of managers) {
          if (activeFullSyncPromises.has(mid) || getActiveQrSummary(mid)) continue;
          const mgrUser = getUser(mid);
          if (!mgrUser) continue;
          const runtime = resolveMcpRuntime(mgrUser, { allowShared: true });
          if (!runtime.configured || !runtime.userDir) continue;
          if (profileLocks.has(runtime.userDir)) continue;
          const savedAuth = readSavedAuthMetaSync(runtime.userDir);
          if (!savedAuth.hasSavedSession) continue;
          runSerializedMcpSync(mgrUser, {}, runTransaction).catch(err => {
            console.error('[cainiao-auto-sync]', err?.message || err);
          });
        }
      } catch (err) {
        // 定时后台同步容错，不影响主服务请求
        console.error('[cainiao-auto-sync]', err?.message || err);
      }
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  return {
    mcpStatus,
    listVisibleCainiaoPackages,
    ingestPackages,
    triggerMcpLogin,
    startQrSession,
    pollQrSession,
    cancelQrSession,
    syncFromMcp,
    maybeAutoSyncOnVisit,
    startBackgroundAutoSyncLoop,
  };
}
