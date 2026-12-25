/**
 * @file       repos.mjs
 * @brief      个人工作区 MCP 领域工具 9：团队业务 Git 仓库、相册与上位机固件源码（/repos/、/albums/、/firmware/）。
 */

import { fail } from '../../auth.mjs';
import { assertMcpObjectArgs, cleanMcpText } from '../../core/mcp-engine.mjs';
import { mcpInternalCaller } from '../internal-caller.mjs';

export const repoTools = [
  {
    name: 'repos_query',
    scope: 'repos:read',
    description: '只读浏览站内托管的团队业务 Git 仓库（CAD、嵌入式工程、文档等用户数据仓库，物理隔离网站自身源码）：list（仓库列表）、get（仓库概览）、branches（分支列表）、tree（目录结构）、browse（浏览目录或读取文本文件内容）、history（提交记录）、compare（对比两个版本）、pulls（合并请求列表）、pull_detail（PR 详情）、locks（LFS 文件锁）、inbox（仓库协作收件箱）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'branches', 'tree', 'browse', 'history', 'compare', 'pulls', 'pull_detail', 'locks', 'inbox'] },
        repo: { type: 'string', description: '业务仓库名称（list / inbox / 全局 pulls 时可省略）' },
        ref: { type: 'string', description: '分支名或 commit OID，默认 main' },
        base: { type: 'string', description: 'compare 时的基准分支或提交' },
        head: { type: 'string', description: 'compare 时的目标分支或提交' },
        path: { type: 'string', description: '仓库内相对文件/目录路径' },
        pullNumber: { type: 'integer', minimum: 1, description: 'pull_detail 时的 PR 编号' },
        cursor: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'list') return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/repos' });
      if (args.action === 'inbox') return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/inbox' });
      if (args.action === 'pulls' && !args.repo) return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/pulls' });

      const repo = cleanMcpText(args.repo, 80, '仓库名称', true);
      const base = `/api/repos/${encodeURIComponent(repo)}`;
      switch (args.action) {
        case 'get':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: base });
        case 'branches':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `${base}/branches` });
        case 'tree':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `${base}/tree`, query: { ref: args.ref || 'main', path: args.path || '' } });
        case 'browse':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `${base}/browse`, query: { ref: args.ref || 'main', path: args.path || '' } });
        case 'history':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `${base}/history`, query: { ref: args.ref || 'main', path: args.path || '', cursor: args.cursor || '0' } });
        case 'compare':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `${base}/compare`, query: { base: args.base || 'main', head: args.head || args.ref || 'main', path: args.path || '' } });
        case 'pulls':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `${base}/pulls` });
        case 'pull_detail': {
          const num = Math.trunc(Number(args.pullNumber));
          if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的 pullNumber。');
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `${base}/pulls/${num}`, query: { path: args.path || '' } });
        }
        case 'locks':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `${base}/locks` });
        default:
          fail(400, '未知的仓库查询操作。');
      }
    },
  },
  {
    name: 'repos_mutate',
    scope: 'repos:write',
    description: '在有权限的团队业务 Git 仓库中执行协作写入（仅限用户数据仓库，绝不触碰网站自身代码）：create_repo（创建新业务仓库）、update_repo（更新描述或分组）、create_branch / delete_branch（管理分支）、commit_file（在线提交更新单个文本文件）、fork（派生仓库）、create_pull / act_pull（发起或评审/合并 PR）、lock_file / unlock_file（LFS 文件锁）、preference（星标/关注仓库）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'create_repo', 'update_repo', 'create_branch', 'delete_branch',
            'commit_file', 'fork', 'create_pull', 'act_pull',
            'lock_file', 'unlock_file', 'preference',
          ],
        },
        repo: { type: 'string', description: '除 create_repo 外必填目标仓库名称' },
        pullNumber: { type: 'integer', minimum: 1, description: 'act_pull 时必填 PR 编号' },
        pullAction: { type: 'string', enum: ['comment', 'approve', 'request_changes', 'merge', 'close', 'reopen'], description: 'act_pull 时的动作' },
        lockId: { type: 'string', description: 'unlock_file 时必填锁 ID' },
        payload: { type: 'object', description: '具体参数对象（如 commit_file: { branch, path, text, message, expectedHead }；create_branch: { name, from }；create_pull: { title, body, base, head, source }）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (args.action === 'create_repo') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: '/api/repos', jsonBody: data });
      }
      const repo = cleanMcpText(args.repo, 80, '仓库名称', true);
      const base = `/api/repos/${encodeURIComponent(repo)}`;
      switch (args.action) {
        case 'update_repo':
          return mcpInternalCaller(ctx, runtime, { method: 'PATCH', pathname: base, jsonBody: data });
        case 'create_branch':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/branches`, jsonBody: data });
        case 'delete_branch':
          return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: `${base}/branches`, jsonBody: data });
        case 'commit_file':
          return mcpInternalCaller(ctx, runtime, { method: 'PUT', pathname: `${base}/file`, jsonBody: data });
        case 'fork':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/forks`, jsonBody: data });
        case 'create_pull':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/pulls`, jsonBody: data });
        case 'act_pull': {
          const num = Math.trunc(Number(args.pullNumber));
          if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的 pullNumber。');
          const pAct = cleanMcpText(args.pullAction, 32, 'pullAction', true);
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/pulls/${num}/${encodeURIComponent(pAct)}`, jsonBody: data });
        }
        case 'lock_file':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/locks`, jsonBody: data });
        case 'unlock_file': {
          const lockId = cleanMcpText(args.lockId, 64, 'lockId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/locks/${encodeURIComponent(lockId)}/unlock`, jsonBody: data });
        }
        case 'preference':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/preferences`, jsonBody: data });
        default:
          fail(400, '不支持的仓库修改操作。');
      }
    },
  },
  {
    name: 'albums_access',
    scope: 'repos:read',
    description: '相册工作区（/albums/）：list（相册仓库列表）、view（查看相册活动与照片）、stars（查看星标）、set_star（星标/取消星标照片或活动，需 repos:write）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'view', 'stars', 'set_star'] },
        repo: { type: 'string', description: '相册仓库名称（除 list 外必填）' },
        ref: { type: 'string', description: '默认 main' },
        targetKind: { type: 'string', enum: ['activity', 'photo'] },
        targetId: { type: 'string', description: '24 位十六进制照片或活动 ID' },
        starred: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'list') return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/albums' });
      const repo = cleanMcpText(args.repo, 80, '相册仓库名', true);
      const base = `/api/repos/${encodeURIComponent(repo)}`;
      if (args.action === 'view') {
        return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `${base}/album`, query: { ref: args.ref || 'main' } });
      }
      if (args.action === 'stars') {
        return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `${base}/album/stars`, query: { ref: args.ref || 'main' } });
      }
      if (!ctx.scopes.has('repos:write')) fail(403, '修改相册星标需要令牌授予 repos:write 权限。');
      const kind = args.targetKind === 'activity' ? 'activity' : 'photo';
      const tid = cleanMcpText(args.targetId, 40, 'targetId', true);
      return mcpInternalCaller(ctx, runtime, {
        method: args.starred === false ? 'DELETE' : 'PUT',
        pathname: `${base}/album/stars/${kind}/${encodeURIComponent(tid)}`,
        query: { ref: args.ref || 'main' },
      });
    },
  },
  {
    name: 'firmware_access',
    scope: 'repos:read',
    description: '上位机固件源码工作区（/firmware/）：overview（各车组与板卡固件分支概览）、files（文件列表）、read_file（读取固件源码文件）、history（提交历史）、compare（对比分支）、commit（向有权限的车辆分支提交固件代码更改，需 repos:write；物理禁止远程烧录 flash 与权限变更）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['overview', 'files', 'read_file', 'history', 'compare', 'commit'] },
        ref: { type: 'string', description: 'main 或 teams/<group>/<dji|dm>' },
        oid: { type: 'string' },
        path: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        baseRef: { type: 'string' },
        headRef: { type: 'string' },
        expectedHead: { type: 'string', description: 'commit 时的期望分支最新 commit OID' },
        message: { type: 'string', description: 'commit 时的提交说明' },
        files: {
          type: 'array',
          description: 'commit 时的更改数组：[{ path, text } 或 { path, remove: true }]',
          items: { type: 'object' },
        },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'overview') return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/firmware' });
      if (args.action === 'files') {
        return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/firmware/files', query: { ref: args.ref || 'main', oid: args.oid || '' } });
      }
      if (args.action === 'read_file') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'GET',
          pathname: '/api/firmware/file',
          query: { ref: args.ref || 'main', oid: args.oid || '', path: cleanMcpText(args.path, 512, 'path', true) },
        });
      }
      if (args.action === 'history') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'GET',
          pathname: '/api/firmware/history',
          query: { ref: args.ref || 'main', oid: args.oid || '', path: args.path || '', offset: args.offset || 0 },
        });
      }
      if (args.action === 'compare') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'GET',
          pathname: '/api/firmware/compare',
          query: { baseRef: args.baseRef || 'main', headRef: args.headRef || args.ref || 'main', path: args.path || '' },
        });
      }
      if (args.action === 'commit') {
        if (!ctx.scopes.has('repos:write')) fail(403, '提交固件源码修改需要令牌授予 repos:write 权限。');
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: '/api/firmware/commits',
          jsonBody: {
            ref: cleanMcpText(args.ref, 120, 'ref', true),
            expectedHead: cleanMcpText(args.expectedHead, 64, 'expectedHead', true),
            message: cleanMcpText(args.message, 300, 'message', true),
            files: args.files || [],
          },
        });
      }
      fail(400, '未知的上位机固件操作。');
    },
  },
];
