/**
 * @file       docs.mjs
 * @brief      个人工作区 MCP 领域工具 8：协作文档与结构化数据表（/collab-docs/）。
 */

import { fail } from '../../auth.mjs';
import { assertMcpObjectArgs } from '../../core/mcp-engine.mjs';
import { mcpInternalCaller } from '../internal-caller.mjs';

export const docTools = [
  {
    name: 'collab_docs_query',
    scope: 'docs:read',
    description: '查询「协作文档」知识库（/collab-docs/）：list（列出各组空间文档、数据表与内置模板）、detail（获取单篇文档正文、结构化表格数据、修订历史与评论）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'detail'] },
        docId: { type: 'integer', minimum: 1, description: 'action=detail 时必填文档 ID' },
        space: { type: 'string', description: '空间筛选（机械组/硬件组/电控组/算法组/宣运组/跨组通用）' },
        category: { type: 'string' },
        vehicleTag: { type: 'string' },
        docType: { type: 'string', enum: ['doc', 'sheet'] },
        starred: { type: 'boolean' },
        q: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'list') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'GET',
          pathname: '/api/collab-docs',
          query: {
            space: args.space || '',
            category: args.category || '',
            vehicleTag: args.vehicleTag || '',
            docType: args.docType || '',
            starred: args.starred ? '1' : '',
            q: args.q || '',
          },
        });
      }
      const docId = Math.trunc(Number(args.docId));
      if (!Number.isSafeInteger(docId) || docId < 1) fail(400, '请提供有效的 docId。');
      return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/collab-docs/${docId}` });
    },
  },
  {
    name: 'collab_docs_mutate',
    scope: 'docs:write',
    description: '新建或编辑「协作文档」与结构化数据表：create（新建富文本文档或数据表）、update（保存正文/表格或元数据）、act（comment 评论 / star 收藏 / pin 置顶 / restore_revision 恢复历史版本）、delete（删除）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'act', 'delete'] },
        docId: { type: 'integer', minimum: 1, description: '除 create 外必填文档 ID' },
        payload: {
          type: 'object',
          description: 'create/update: { title, space:"电控组"|"跨组通用", category, vehicleTag, docType:"doc"|"sheet", summary, content, sheetData:{ columns, rows }, editPolicy }；act: { action:"comment"|"star"|"pin"|"restore_revision", body, revisionId }',
        },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.space !== undefined && data.spaceName === undefined) data.spaceName = data.space;
      if (data.content !== undefined && data.contentMd === undefined) data.contentMd = data.content;
      if (data.sheetData !== undefined && data.tableData === undefined) data.tableData = data.sheetData;
      if (data.editPolicy !== undefined && data.editScope === undefined) data.editScope = data.editPolicy;
      if (args.action === 'create') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: '/api/collab-docs', jsonBody: data });
      }
      const docId = Math.trunc(Number(args.docId));
      if (!Number.isSafeInteger(docId) || docId < 1) fail(400, '请提供有效的 docId。');
      if (args.action === 'update') {
        return mcpInternalCaller(ctx, runtime, { method: 'PATCH', pathname: `/api/collab-docs/${docId}`, jsonBody: data });
      }
      if (args.action === 'delete') {
        return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: `/api/collab-docs/${docId}` });
      }
      return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `/api/collab-docs/${docId}/actions`, jsonBody: data });
    },
  },
];
