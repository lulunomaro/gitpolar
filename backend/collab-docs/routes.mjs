/**
 * @file       routes.mjs
 * @brief      在线协作文档声明式薄 HTTP 路由表（/api/collab-docs*）。
 */

import { authenticate, body, fail, json, requireOrigin } from '../auth.mjs';
import { createRouter } from '../core/router.mjs';
import { serveCollabImage, uploadCollabImage } from './media.mjs';
import { assertCollabDocActor, collabDocsService } from './service.mjs';

function requireDocUser(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth) fail(401, '请先登录后再访问协作文档。');
  if (mutate && !auth.token) requireOrigin(req);
  return assertCollabDocActor(auth.user);
}

const collabDocsRouter = createRouter({
  prefix: '/api/collab-docs',
  methodNotAllowed: () => fail(405, '不支持此请求方法。'),
});

collabDocsRouter.get('/', (_req, res, _rp, ctx) =>
  json(res, collabDocsService.list(ctx.user, ctx.params)),
);

collabDocsRouter.post('/', async (req, res, _rp, ctx) =>
  json(res, collabDocsService.create(ctx.user, await body(req, 2 * 1024 * 1024)), 201),
);

collabDocsRouter.post('/images', async (req, res, _rp, ctx) =>
  json(res, await uploadCollabImage(req, ctx.user, ctx.params), 201),
);

collabDocsRouter.on(['GET', 'HEAD'], '/images/:fileId([a-fA-F0-9-]{36})', (req, res, rp) =>
  serveCollabImage(req, res, rp.fileId.toLowerCase()),
);

collabDocsRouter.get('/:docId([1-9]\\d*)', (_req, res, rp, ctx) =>
  json(res, collabDocsService.detail(ctx.user, Number(rp.docId))),
);

collabDocsRouter.patch('/:docId([1-9]\\d*)', async (req, res, rp, ctx) =>
  json(res, collabDocsService.update(ctx.user, Number(rp.docId), await body(req, 2 * 1024 * 1024))),
);

collabDocsRouter.delete('/:docId([1-9]\\d*)', async (_req, res, rp, ctx) =>
  json(res, await collabDocsService.remove(ctx.user, Number(rp.docId))),
);

collabDocsRouter.post('/:docId([1-9]\\d*)/actions', async (req, res, rp, ctx) =>
  json(res, collabDocsService.act(ctx.user, Number(rp.docId), await body(req, 1024 * 1024))),
);

collabDocsRouter.post('/:docId([1-9]\\d*)/presence', async (req, res, rp, ctx) =>
  json(res, collabDocsService.presence(ctx.user, Number(rp.docId), await body(req, 16 * 1024))),
);

/**
 * @brief      在线协作文档顶层 HTTP API 分发入口（/api/collab-docs*）。
 */
export async function collabDocsApi(req, res, pathname, params) {
  const mutate = !['GET', 'HEAD'].includes(req.method);
  const user = requireDocUser(req, mutate);
  const searchParams =
    params instanceof URLSearchParams
      ? params
      : new URLSearchParams(req.url?.split('?')[1] || '');
  const handled = await collabDocsRouter.dispatch(req, res, pathname, {
    user,
    params: searchParams,
  });
  if (!handled) {
    fail(404, '找不到该协作文档接口。');
  }
}
