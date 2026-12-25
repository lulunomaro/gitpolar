/**
 * @file       procurement.mjs
 * @brief      个人工作区 MCP 领域工具 4：采购与 CNC 工作区及入库管理（/procurement/、/warehouse/）。
 */

import { fail } from '../../auth.mjs';
import { assertMcpObjectArgs, cleanMcpText } from '../../core/mcp-engine.mjs';
import { procurementService } from '../../procurement.mjs';
import { mcpInternalCaller } from '../internal-caller.mjs';
import { resolveTeamIdInput } from '../user-lookups.mjs';

export const procurementTools = [
  {
    name: 'procurement_query',
    scope: 'procurement:read',
    description: '查询采购与 CNC 工作区：context（我的采购职责与车组）、list（申请单列表）、detail（申请单详情）、inbox（我的待办审批与待取件）、workbench（物料级工作台）、progress（包裹物流总览）、reports（汇总报表，需组长/负责人/项管职责）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['context', 'list', 'detail', 'inbox', 'workbench', 'progress', 'reports'] },
        requestId: { type: 'string', description: 'action=detail 时必填采购单 ID' },
        includeTrashed: { type: 'boolean', description: 'action=detail 时是否包含回收站单据' },
        teamId: { type: 'string', description: '车组 ID 或中文车组名' },
        state: { type: 'string', description: '状态：draft/submitted/rejected/approved/ordered/received/stocked/machining' },
        requestKind: { type: 'string', enum: ['procurement', 'cnc'] },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account', 'invoice_pending', 'invoice_uploaded'] },
        cncChannel: { type: 'string', enum: ['quanzhou', 'inhouse'] },
        category: { type: 'string' },
        stage: { type: 'string' },
        q: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs) {
      const args = assertMcpObjectArgs(rawArgs);
      const actor = await procurementService.resolveActor(ctx.user);
      const teamId = args.teamId ? resolveTeamIdInput(args.teamId, false) : '';
      const params = new URLSearchParams();
      if (teamId) params.set('teamId', teamId);
      for (const k of ['state', 'requestKind', 'procurementChannel', 'cncChannel', 'category', 'stage', 'q', 'offset', 'limit']) {
        if (args[k] !== undefined && args[k] !== null && args[k] !== '') params.set(k, String(args[k]));
      }
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(args.limit) || 50)));
      return procurementService.transaction(() => {
        if (args.action === 'context') {
          const meta = procurementService.meta(actor);
          return {
            user: { id: actor.id, username: actor.username, name: actor.name || actor.username, agency: Boolean(actor.agency) },
            roles: {
              procurementChief: Boolean(meta.procurementChief),
              cncManager: Boolean(meta.cncManager),
              cainiaoManager: Boolean(meta.cainiaoManager),
              projectManager: Boolean(meta.projectManager),
              canViewReports: Boolean(meta.canViewReports),
              canSeeInventory: Boolean(meta.canSeeInventory),
              canQuote: Boolean(procurementService.canQuote(actor)),
            },
            teams: meta.teams || [],
            categories: meta.categories || ['CNC', '碳纤维', '玻璃纤维', '铝方管', '3D打印', '板材', '原料', '标准件', 'PCB打样', '电子元器件', '开发板与模块', '线材', '宣传物料', '其他'],
            states: meta.states,
          };
        }
        if (args.action === 'list') {
          const all = procurementService.listRequests(actor, params);
          return { total: all.length, requests: all.slice(0, limit) };
        }
        if (args.action === 'detail') {
          const reqId = cleanMcpText(args.requestId, 64, '采购申请 ID', true);
          return { request: procurementService.detail(actor, reqId, { allowTrashed: Boolean(args.includeTrashed) }) };
        }
        if (args.action === 'inbox') {
          return {
            requests: procurementService.pendingRequests(actor),
            arrivedRequests: procurementService.arrivedPickupRequests(actor),
          };
        }
        if (args.action === 'workbench') {
          if (!params.get('limit')) params.set('limit', String(limit));
          return procurementService.workbench(actor, params);
        }
        if (args.action === 'progress') {
          return procurementService.progressOverview(actor, params);
        }
        if (args.action === 'reports') {
          const requests = procurementService.reportRequests(actor, params);
          const items = procurementService.reportItems(actor, params);
          return {
            requestCount: requests.length,
            itemCount: items.length,
            requests: requests.slice(0, limit),
            items: items.slice(0, limit),
          };
        }
        fail(400, '未知的采购查询动作。');
      }, false);
    },
  },
  {
    name: 'procurement_inventory',
    scope: 'procurement:read',
    description: '查询仓库现有库存列表（action="list"），或对计划采购的物料执行实时库存/在途智能配对（action="match"）以避免重复采购。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'match'] },
        q: { type: 'string', description: 'action=list 时的搜索词' },
        category: { type: 'string' },
        kind: { type: 'string', enum: ['standard', 'machining'] },
        items: {
          type: 'array',
          description: 'action=match 时待匹配的物料数组（包含 name, spec, quantity, unit, category 等）',
          items: { type: 'object' },
        },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs) {
      const args = assertMcpObjectArgs(rawArgs);
      const actor = await procurementService.resolveActor(ctx.user);
      if (!procurementService.canSeeInventory(actor)) fail(403, '当前账号无权查看仓库库存。');
      return procurementService.transaction(() => {
        if (args.action === 'list') {
          const params = new URLSearchParams();
          for (const k of ['q', 'category', 'kind']) {
            if (args[k]) params.set(k, String(args[k]));
          }
          return procurementService.inventory(params);
        }
        if (!Array.isArray(args.items) || !args.items.length) fail(400, 'action=match 时请提供非空 items 数组。');
        return procurementService.matchInventoryForProcurement({ items: args.items });
      }, false);
    },
  },
  {
    name: 'procurement_create_request',
    scope: 'procurement:write',
    description: '发采购 / CNC 申请单：支持创建草稿（submit=false）或直接提交审批（submit=true）。每个标准件物料建议提供 name、spec、quantity、unit、unitPrice（元）或 unitPriceCents（分）、url、vendor、category。',
    inputSchema: {
      type: 'object',
      required: ['title', 'items'],
      properties: {
        title: { type: 'string', description: '采购单标题' },
        teamId: { type: 'string', description: '所属车组 ID 或中文组名（如“机械组”“电控组”）' },
        requestKind: { type: 'string', enum: ['procurement', 'cnc'], description: '默认 procurement' },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account'], description: '普通采购渠道：agency（走公司代理）或 public_account（走公账，审批后补发票）' },
        cncChannel: { type: 'string', enum: ['quanzhou', 'inhouse'], description: 'CNC 加工方式：quanzhou（发铨洲加工，默认优先 6.8 活动）或 inhouse（找李然加工 / 队内自加工）' },
        notes: { type: 'string', description: '整单用途备注' },
        submit: { type: 'boolean', description: '是否创建后立即提交进入组长初审（默认 true）' },
        items: {
          type: 'array',
          minItems: 1,
          description: '物料明细数组，每项如 { kind:"standard", name:"M3内六角螺丝", spec:"M3x12 12.9级", quantity:50, unit:"颗", unitPrice:0.15, vendor:"立创/淘宝", url:"https://...", category:"标准件", note:"" }。category 可选值：CNC、碳纤维、玻璃纤维、铝方管、3D打印、板材、原料、标准件、PCB打样、电子元器件、开发板与模块、线材、宣传物料、其他',
          items: { type: 'object' },
        },
      },
      additionalProperties: true,
    },
    async execute(ctx, rawArgs) {
      const args = assertMcpObjectArgs(rawArgs);
      const actor = await procurementService.resolveActor(ctx.user);
      const resolvedTeamId = args.teamId ? resolveTeamIdInput(args.teamId, true) : undefined;
      const wantSubmit = args.submitImmediately !== undefined ? Boolean(args.submitImmediately) : (args.submit !== false);
      const payload = {
        ...args,
        ...(resolvedTeamId ? { teamId: resolvedTeamId } : {}),
        submitImmediately: wantSubmit,
      };
      return procurementService.transaction(() => procurementService.createRequest(actor, payload), true);
    },
  },
  {
    name: 'procurement_mutate',
    scope: 'procurement:write',
    description: '对采购/CNC 单据执行后续操作（严格校验本人实时职责）：edit（编辑草稿/退回单）、trash/restore（移入或恢复回收站）、workflow（submit/withdraw/approve/reject/chiefApprove/chiefReject/order/orderReject/receive/cncApprove/cncReject/cncComplete/returnItem/addRejectNote）、parcel（快递包裹增删改）、quote（铨洲询价批次）。',
    inputSchema: {
      type: 'object',
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['edit', 'trash', 'restore', 'workflow', 'parcel_add', 'parcel_update', 'parcel_remove', 'quote_create', 'quote_get', 'quote_update'] },
        requestId: { type: 'string', description: '采购申请单 ID' },
        workflowAction: {
          type: 'string',
          enum: ['submit', 'withdraw', 'approve', 'reject', 'chiefApprove', 'chiefReject', 'order', 'orderReject', 'receive', 'cncApprove', 'cncReject', 'cncComplete', 'cncProcessingReject', 'returnItem', 'addRejectNote'],
          description: 'operation=workflow 时必填具体流转动作',
        },
        payload: { type: 'object', description: '对应操作的参数对象（如 edit 的 title/items/submit；workflow 的 note/reason/orderReference/trackingNumber/procurementChannel；parcel 的 trackingNumber/carrier/pickupCode；quote 的 batchId/itemIds/results）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs) {
      const args = assertMcpObjectArgs(rawArgs);
      const actor = await procurementService.resolveActor(ctx.user);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.teamId) data.teamId = resolveTeamIdInput(data.teamId, true);

      if (args.operation === 'quote_create') {
        if (!Array.isArray(data.itemIds) || !data.itemIds.length) fail(400, 'payload.itemIds 不能为空。');
        return procurementService.transaction(() => ({ batch: procurementService.quotes.create(actor, { itemIds: data.itemIds }) }), true);
      }
      if (args.operation === 'quote_get') {
        const batchId = cleanMcpText(data.batchId, 64, '报价批次 ID', true);
        return procurementService.transaction(() => ({ batch: procurementService.quotes.batch(actor, batchId) }), false);
      }
      if (args.operation === 'quote_update') {
        const batchId = cleanMcpText(data.batchId, 64, '报价批次 ID', true);
        const { batchId: _omit, ...rest } = data;
        return procurementService.transaction(() => ({ batch: procurementService.quotes.update(actor, batchId, rest) }), true);
      }

      const reqId = cleanMcpText(args.requestId || data.requestId, 64, '采购申请 ID', true);
      if (args.operation === 'edit') {
        return procurementService.transaction(() => {
          const hasEditFields = ['title', 'notes', 'items', 'teamId', 'imageFileIds', 'procurementChannel', 'cncChannel'].some(key => Object.hasOwn(data, key));
          const wantSubmit = data.submit === true || data.submitImmediately === true;
          let res = null;
          if (hasEditFields || !wantSubmit) {
            res = procurementService.editRequest(actor, reqId, data);
          }
          if (wantSubmit) {
            res = procurementService.act(actor, reqId, {
              action: 'submit',
              ...(data.teamId ? { teamId: data.teamId } : {}),
              ...(data.procurementChannel ? { procurementChannel: data.procurementChannel } : {}),
              ...(data.cncChannel ? { cncChannel: data.cncChannel } : {}),
            });
          }
          return res;
        }, true);
      }
      if (args.operation === 'trash') {
        return procurementService.transaction(() => procurementService.trashRequest(actor, reqId, { reason: data.reason || '' }), true);
      }
      if (args.operation === 'restore') {
        return procurementService.transaction(() => procurementService.restoreRequest(actor, reqId, { reason: data.reason || '' }), true);
      }
      if (args.operation === 'workflow') {
        const action = cleanMcpText(args.workflowAction || data.action, 40, 'workflowAction', true);
        return procurementService.transaction(() => procurementService.act(actor, reqId, { ...data, action }), true);
      }
      if (args.operation === 'parcel_add') {
        return procurementService.transaction(() => procurementService.logistics.addParcel(actor, reqId, data), true);
      }
      if (args.operation === 'parcel_update') {
        const parcelId = cleanMcpText(data.parcelId, 64, '包裹 ID', true);
        return procurementService.transaction(() => procurementService.logistics.updateParcel(actor, reqId, parcelId, data), true);
      }
      if (args.operation === 'parcel_remove') {
        const parcelId = cleanMcpText(data.parcelId, 64, '包裹 ID', true);
        return procurementService.transaction(() => procurementService.logistics.removeParcel(actor, reqId, parcelId), true);
      }
      fail(400, '不支持的采购操作类型。');
    },
  },
  {
    name: 'warehouse_access',
    scope: 'procurement:read',
    description: '入库管理工作台：查询待入库物料与近期已入库流水（action="list"），或对已到货物料执行批量签收入库（action="batch_receive"，需同时授予 procurement:write 且账号具备入库权限）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'batch_receive'] },
        itemIds: { type: 'array', items: { type: 'string' }, description: 'action=batch_receive 时待入库物料 ID 列表（1–50 个）' },
        location: { type: 'string', description: '入库存放库位（如“电控柜 B-02”）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'list') {
        return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/warehouse' });
      }
      if (!ctx.scopes.has('procurement:write')) {
        fail(403, '批量入库需要令牌授予 procurement:write 权限。');
      }
      if (!Array.isArray(args.itemIds) || !args.itemIds.length) fail(400, '请提供 itemIds 数组。');
      return mcpInternalCaller(ctx, runtime, {
        method: 'POST',
        pathname: '/api/warehouse/pending/batch-receive',
        query: {
          itemIds: args.itemIds.join(','),
          location: args.location || '',
        },
        jsonBody: {},
      });
    },
  },
];
