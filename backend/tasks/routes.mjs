/**
 * @file       routes.mjs
 * @brief      任务中心声明式 HTTP 路由表（/api/tasks）与零流直调 tasksService（Layer 5）。
 */

import { body, fail, json } from '../auth.mjs';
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
    readJson: (maxBytes) => body(req, maxBytes),
    sendJson: (payload, status = 200) => json(res, payload, status),
  };
  const handled = await tasksRouter.dispatch(req, res, pathname, ctx);
  if (!handled) {
    fail(404, '找不到该任务接口。');
  }
}

function assertTaskServiceActor(user) {
  if (!user?.id) {
    fail(401, '请先登录后再访问任务中心。');
  }
  if (user.agency) {
    fail(403, '公司代理账号仅可访问采购工作区工具。');
  }
  return user;
}

export const tasksService = Object.freeze({
  async resolveContext(user) {
    assertTaskServiceActor(user);
    return resolveTaskActorContext(user);
  },
  async list(user, query = {}) {
    assertTaskServiceActor(user);
    const { org } = await resolveTaskActorContext(user);
    return listTasksPayload(user, org, buildSearchParams(query), getFeishuSyncSummary(org));
  },
  async detail(user, number) {
    assertTaskServiceActor(user);
    const { org } = await resolveTaskActorContext(user);
    return { task: getTaskDetail(user, org, Number(number)) };
  },
  async create(user, input) {
    assertTaskServiceActor(user);
    const { dynamicTeamIds } = await resolveTaskActorContext(user);
    return createTask(user, dynamicTeamIds, input);
  },
  async act(user, number, input) {
    assertTaskServiceActor(user);
    const { dynamicTeamIds } = await resolveTaskActorContext(user);
    return actOnTask(user, dynamicTeamIds, Number(number), input);
  },
  async remove(user, number) {
    assertTaskServiceActor(user);
    const { dynamicTeamIds } = await resolveTaskActorContext(user);
    return actOnTask(user, dynamicTeamIds, Number(number), { action: 'delete' });
  },
});
