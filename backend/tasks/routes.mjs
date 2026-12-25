/**
 * @file       routes.mjs
 * @brief      任务中心声明式 HTTP 路由表（/api/tasks）与零流直调 tasksService（Layer 5）。
 */

import { body, fail, json } from '../auth.mjs';
import { DIRECT_PASS_THROUGH, registerDirectService } from '../core/internal-call.mjs';
import { createRouter } from '../core/router.mjs';
import { requireTaskContext, resolveTaskActorContext, updateRoster } from './access.mjs';
import { actOnTask, createTask, getTaskDetail, listTasksPayload } from './workflow.mjs';
import { getFeishuSyncSummary, saveFeishuSyncConfig, syncFeishuProjects } from './feishu-sync.mjs';

function buildSearchParams(input) {
  if (input instanceof URLSearchParams) return input;
  const out = new URLSearchParams();
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== null && v !== '') {
      out.set(k, String(v));
    }
  }
  return out;
}

const tasksRouter = createRouter({
  prefix: '/api/tasks',
  methodNotAllowed: () => fail(405, '不支持此请求方法。'),
});

tasksRouter.get('/', (_req, _res, _rp, ctx) =>
  ctx.sendJson(listTasksPayload(ctx.user, ctx.org, ctx.params, getFeishuSyncSummary(ctx.org))),
);

tasksRouter.post('/', async (_req, _res, _rp, ctx) =>
  ctx.sendJson(createTask(ctx.user, ctx.dynamicTeamIds, await ctx.readJson()), 201),
);

tasksRouter.post('/roster', async (req, _res, _rp, ctx) => {
  if (ctx.direct) {
    fail(403, '安全拦截：个人 MCP 已物理隔离站点管理、账号职务分配与未列入白名单的内部接口。');
  }
  const payload = await ctx.readJson();
  const freshCtx = await requireTaskContext(req, true);
  return ctx.sendJson(updateRoster(freshCtx.user, freshCtx.org, payload));
});

tasksRouter.get('/feishu-projects', (_req, _res, _rp, ctx) =>
  ctx.sendJson({ feishuProjectSync: getFeishuSyncSummary(ctx.org) }),
);

tasksRouter.post('/feishu-projects', async (_req, _res, _rp, ctx) =>
  ctx.sendJson(saveFeishuSyncConfig(ctx.user, ctx.org, await ctx.readJson())),
);

tasksRouter.post('/feishu-projects/sync', async (_req, _res, _rp, ctx) =>
  ctx.sendJson(await syncFeishuProjects(ctx.user, ctx.dynamicTeamIds, await ctx.readJson())),
);

tasksRouter.get('/:number([1-9]\\d*)', (_req, _res, rp, ctx) =>
  ctx.sendJson({ task: getTaskDetail(ctx.user, ctx.org, Number(rp.number)) }),
);

tasksRouter.on(['POST', 'PATCH'], '/:number([1-9]\\d*)', async (_req, _res, rp, ctx) =>
  ctx.sendJson(actOnTask(ctx.user, ctx.dynamicTeamIds, Number(rp.number), await ctx.readJson())),
);

tasksRouter.delete('/:number([1-9]\\d*)', (_req, _res, rp, ctx) =>
  ctx.sendJson(actOnTask(ctx.user, ctx.dynamicTeamIds, Number(rp.number), { action: 'delete' })),
);

/**
 * @brief      任务中心顶层 HTTP API 分发入口（/api/tasks*）。
 */
export async function tasksApi(req, res, pathname, params) {
  const mutate = !['GET', 'HEAD'].includes(req.method);
  const { user, org, dynamicTeamIds } = await requireTaskContext(req, mutate);
  const ctx = {
    user,
    org,
    dynamicTeamIds,
    params: buildSearchParams(params),
    direct: false,
    readJson: (maxBytes) => body(req, maxBytes),
    sendJson: (payload, status = 200) => json(res, payload, status),
  };
  const handled = await tasksRouter.dispatch(req, res, pathname, ctx);
  if (!handled) {
    fail(404, '找不到该任务接口。');
  }
}

const DIRECT_ALLOWED_PATH_RE = /^\/api\/tasks(?:\/\d+)?$/;

function assertDirectTasksPathAllowed(pathname) {
  if (!DIRECT_ALLOWED_PATH_RE.test(String(pathname || ''))) {
    fail(403, '安全拦截：个人 MCP 已物理隔离站点管理、账号职务分配与未列入白名单的内部接口。');
  }
}

async function invokeTasksDirect({
  user,
  method = 'GET',
  pathname = '/api/tasks',
  query,
  params,
  body: inputBody,
  jsonBody,
  headers = {},
} = {}) {
  assertDirectTasksPathAllowed(pathname);
  const { org, dynamicTeamIds } = await resolveTaskActorContext(user);
  const hasExplicitPayload = jsonBody !== undefined || inputBody !== undefined;
  const payloadValue = jsonBody !== undefined ? jsonBody : inputBody;
  const pseudoReq = {
    method: String(method || 'GET').toUpperCase(),
    url: pathname,
    headers,
  };
  let responded = false;
  const ctx = {
    user,
    org,
    dynamicTeamIds,
    params: params instanceof URLSearchParams ? params : buildSearchParams(query),
    direct: true,
    result: undefined,
    statusCode: 200,
    readJson: async () => (hasExplicitPayload ? payloadValue : {}),
    sendJson: (payload, status = 200) => {
      responded = true;
      ctx.statusCode = status;
      ctx.result = payload;
    },
  };
  const handled = await tasksRouter.dispatch(pseudoReq, null, pathname, ctx);
  if (!handled) {
    fail(404, '找不到该任务接口。');
  }
  return responded ? ctx.result : { ok: true };
}

async function invokeTasksMcpDirect(call) {
  const { runtime, pathname } = call || {};
  // 纵深防御：与 internal-call.mjs 白名单保持双重物理拦截，严禁直调 /roster 与 /feishu-projects*
  assertDirectTasksPathAllowed(pathname);
  if (
    runtime &&
    typeof runtime.api === 'function' &&
    !('changed' in runtime) &&
    !('events' in runtime)
  ) {
    return DIRECT_PASS_THROUGH;
  }
  return invokeTasksDirect(call);
}

registerDirectService(/^\/api\/tasks(?:\/|$)/, invokeTasksMcpDirect);

export const tasksService = Object.freeze({
  invoke: invokeTasksDirect,
  request(user, method, pathname, { query, jsonBody, headers } = {}) {
    return invokeTasksDirect({ user, method, pathname, query, jsonBody, headers });
  },
  resolveContext: resolveTaskActorContext,
  async list(user, query = {}) {
    const { org } = await resolveTaskActorContext(user);
    return listTasksPayload(user, org, buildSearchParams(query), getFeishuSyncSummary(org));
  },
  async detail(user, number) {
    const { org } = await resolveTaskActorContext(user);
    return { task: getTaskDetail(user, org, Number(number)) };
  },
  async create(user, input) {
    const { dynamicTeamIds } = await resolveTaskActorContext(user);
    return createTask(user, dynamicTeamIds, input);
  },
  async act(user, number, input) {
    const { dynamicTeamIds } = await resolveTaskActorContext(user);
    return actOnTask(user, dynamicTeamIds, Number(number), input);
  },
  async remove(user, number) {
    const { dynamicTeamIds } = await resolveTaskActorContext(user);
    return actOnTask(user, dynamicTeamIds, Number(number), { action: 'delete' });
  },
});
