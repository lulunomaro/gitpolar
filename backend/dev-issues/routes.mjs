/**
 * @file       routes.mjs
 * @brief      开发问题汇总声明式 HTTP 路由表（/api/dev-issues）（Layer 3）。
 */

import { body, fail, json } from '../auth.mjs';
import { createRouter } from '../core/router.mjs';
import { serveDevIssueImage, uploadDevIssueImage } from './media.mjs';
import {
  devIssuesService,
  exportDevIssuesCsv,
  requireDevIssueUser,
  toSearchParams,
} from './service.mjs';

const devIssuesRouter = createRouter({
  prefix: '/api/dev-issues',
  methodNotAllowed: () => fail(405, '不支持此请求方法。'),
});

// 1. 静态路由表（O(1) 精确匹配，严格优先于动态编号参数）
devIssuesRouter.get('/', (_req, res, _rp, ctx) =>
  json(res, devIssuesService.list(ctx.user, ctx.params)),
);

devIssuesRouter.post('/', async (req, res, _rp, ctx) =>
  json(res, devIssuesService.create(ctx.user, await body(req)), 201),
);

devIssuesRouter.on(['GET', 'HEAD'], '/export.csv', (req, res, _rp, ctx) =>
  exportDevIssuesCsv(req, res, ctx.user, ctx.params),
);

devIssuesRouter.post('/images', async (req, res, _rp, ctx) =>
  json(res, await uploadDevIssueImage(req, ctx.user), 201),
);

// 2. 动态参数路由
devIssuesRouter.on(['GET', 'HEAD'], '/images/:fileId([a-f0-9]{32})', (req, res, rp) =>
  serveDevIssueImage(req, res, rp.fileId),
);

devIssuesRouter.get('/:number([1-9]\\d*)', (_req, res, rp, ctx) =>
  json(res, devIssuesService.detail(ctx.user, Number(rp.number))),
);

devIssuesRouter.patch('/:number([1-9]\\d*)', async (req, res, rp, ctx) =>
  json(res, await devIssuesService.update(ctx.user, Number(rp.number), await body(req))),
);

devIssuesRouter.delete('/:number([1-9]\\d*)', async (_req, res, rp, ctx) =>
  json(res, await devIssuesService.remove(ctx.user, Number(rp.number))),
);

devIssuesRouter.post('/:number([1-9]\\d*)/actions', async (req, res, rp, ctx) =>
  json(res, await devIssuesService.act(ctx.user, Number(rp.number), await body(req))),
);

/**
 * @brief      开发问题汇总顶层 HTTP API 分发入口（/api/dev-issues*）。
 */
export async function devIssuesApi(req, res, pathname, params) {
  const mutate = !['GET', 'HEAD'].includes(req.method);
  const user = requireDevIssueUser(req, mutate);
  const searchParams =
    params instanceof URLSearchParams
      ? params
      : params && typeof params === 'object'
        ? toSearchParams(params)
        : new URLSearchParams(req.url?.split('?')[1] || '');

  const handled = await devIssuesRouter.dispatch(req, res, pathname, {
    user,
    params: searchParams,
  });
  if (!handled) {
    fail(404, '找不到该开发问题汇总接口。');
  }
}
