/**
 * @file       messages.mjs
 * @brief      个人工作区 MCP 领域工具 3：站内通知、私信、群聊与群接龙（/notifications/）。
 */

import { fail } from '../../auth.mjs';
import { assertMcpObjectArgs, cleanMcpText } from '../../core/mcp-engine.mjs';
import { mcpInternalCaller } from '../internal-caller.mjs';
import { resolveUserIdInput } from '../user-lookups.mjs';

export const messageTools = [
  {
    name: 'notifications_list',
    scope: 'messages:read',
    description: '获取本人未读通知与私信汇总计数、站内通知列表及飞书离线补发通知设置。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['all', 'task', 'repo', 'issue', 'procurement_approval', 'procurement_progress', 'duty', 'mention'] },
        unreadOnly: { type: 'boolean', description: '仅返回未读通知' },
        beforeId: { type: 'integer', description: '分页游标' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '默认 30' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const [summary, list, settings] = await Promise.all([
        mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/notifications/summary' }),
        mcpInternalCaller(ctx, runtime, {
          method: 'GET',
          pathname: '/api/notifications/list',
          query: {
            category: args.category && args.category !== 'all' ? args.category : '',
            unread: args.unreadOnly ? '1' : '',
            before: args.beforeId || '',
            limit: args.limit || 30,
          },
        }),
        mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/notifications/settings' }),
      ]);
      return { summary, settings, ...list };
    },
  },
  {
    name: 'notifications_manage',
    scope: 'messages:write',
    description: '标记本人站内通知已读（全部已读或按 ID 标记），或切换本人 App 离线飞书机器人补发开关。',
    inputSchema: {
      type: 'object',
      properties: {
        markAllRead: { type: 'boolean', description: '将所有未读站内通知设为已读' },
        category: { type: 'string', description: '配合 markAllRead 仅将某一分类标为已读' },
        ids: { type: 'array', items: { type: 'integer' }, description: '指定要标为已读的通知 ID 数组' },
        feishuNotifyEnabled: { type: 'boolean', description: '可选：开启或关闭本人飞书离线通知补发' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const out = {};
      if (args.markAllRead || (Array.isArray(args.ids) && args.ids.length)) {
        out.readResult = await mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: '/api/notifications/read',
          jsonBody: args.markAllRead
            ? { all: true, ...(args.category ? { category: args.category } : {}) }
            : { ids: args.ids },
        });
      }
      if (typeof args.feishuNotifyEnabled === 'boolean') {
        out.settings = await mcpInternalCaller(ctx, runtime, {
          method: 'PUT',
          pathname: '/api/notifications/settings',
          jsonBody: { feishuNotifyEnabled: args.feishuNotifyEnabled },
        });
      }
      if (!Object.keys(out).length) fail(400, '请指定 markAllRead、ids 或 feishuNotifyEnabled。');
      return out;
    },
  },
  {
    name: 'chat_list_users',
    scope: 'messages:read',
    description: '搜索站内可联系成员名录（返回 userId、username、姓名与职务标签），用于发私信、拉群或指派任务。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '按姓名、用户名或职务模糊搜索' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '默认 60' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const res = await mcpInternalCaller(ctx, runtime, {
        method: 'GET',
        pathname: '/api/notifications/users',
        query: { q: args.q || '' },
      });
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(args.limit) || 60)));
      const users = Array.isArray(res.users) ? res.users : [];
      return { total: users.length, currentUserId: res.currentUserId, users: users.slice(0, limit) };
    },
  },
  {
    name: 'chat_list_conversations',
    scope: 'messages:read',
    description: '列出本人参与的所有私信（dm）与群聊（group）会话及未读数、最新消息预览。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '按会话名称或对方姓名筛选' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      return mcpInternalCaller(ctx, runtime, {
        method: 'GET',
        pathname: '/api/notifications/conversations',
        query: { q: args.q || '' },
      });
    },
  },
  {
    name: 'chat_get_conversation',
    scope: 'messages:read',
    description: '读取指定私信或群聊会话的历史消息、成员列表与群接龙记录。',
    inputSchema: {
      type: 'object',
      required: ['conversationId'],
      properties: {
        conversationId: { type: 'string', description: '会话 UUID' },
        beforeId: { type: 'integer', description: '向前翻页的消息 ID 游标' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '默认 40' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const convId = cleanMcpText(args.conversationId, 64, '会话 ID', true);
      return mcpInternalCaller(ctx, runtime, {
        method: 'GET',
        pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}`,
        query: { before: args.beforeId || '', limit: args.limit || 40 },
      });
    },
  },
  {
    name: 'chat_send_dm',
    scope: 'messages:write',
    description: '一键给指定成员发私信（自动打开或创建双人私信会话并发送文本消息，若对方 App 离线且开启了飞书补发会自动推送飞书提醒）。',
    inputSchema: {
      type: 'object',
      required: ['target', 'body'],
      properties: {
        target: { type: ['string', 'integer'], description: '接收人用户 ID、Git 用户名或真实姓名' },
        body: { type: 'string', description: '私信文本内容（1–4000 字）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const targetUserId = resolveUserIdInput(args.target, '私信接收人');
      const text = cleanMcpText(args.body, 4000, '消息内容', true);
      const dm = await mcpInternalCaller(ctx, runtime, {
        method: 'POST',
        pathname: '/api/notifications/dm',
        jsonBody: { userId: targetUserId, targetUserId },
      });
      const convId = dm?.conversation?.id || dm?.conversationId || dm?.id;
      if (!convId) fail(500, '未能创建私信会话。');
      const sent = await mcpInternalCaller(ctx, runtime, {
        method: 'POST',
        pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/messages`,
        jsonBody: { body: text },
      });
      return { conversationId: convId, conversation: dm.conversation || null, ...sent };
    },
  },
  {
    name: 'chat_send_message',
    scope: 'messages:write',
    description: '向已有的私信或群聊会话（conversationId）发送文本消息（群聊内支持 @姓名 / @用户名 提及）或标记会话已读。',
    inputSchema: {
      type: 'object',
      required: ['conversationId'],
      properties: {
        conversationId: { type: 'string', description: '会话 UUID' },
        body: { type: 'string', description: '要发送的文本消息内容' },
        markRead: { type: 'boolean', description: '是否将会话标记为已读' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const convId = cleanMcpText(args.conversationId, 64, '会话 ID', true);
      const out = {};
      if (typeof args.body === 'string' && args.body.trim()) {
        out.sent = await mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/messages`,
          jsonBody: { body: args.body },
        });
      }
      if (args.markRead) {
        out.read = await mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/read`,
          jsonBody: {},
        });
      }
      if (!Object.keys(out).length) fail(400, '请提供消息正文 body 或设置 markRead: true。');
      return out;
    },
  },
  {
    name: 'chat_manage_group',
    scope: 'messages:write',
    description: '创建或管理站内群聊：create（建群）、update（改群名/群公告）、add_members（拉人）、remove_member（踢人）、leave（退群）、dissolve（解散群）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'add_members', 'remove_member', 'leave', 'dissolve'] },
        conversationId: { type: 'string', description: '除 create 外必填' },
        title: { type: 'string', description: '群名称（create / update）' },
        announcement: { type: 'string', description: '群公告（create / update）' },
        members: { type: 'array', items: { type: ['string', 'integer'] }, description: '成员 ID、用户名或姓名列表（create / add_members）' },
        targetMember: { type: ['string', 'integer'], description: 'remove_member 时要移除的成员 ID、用户名或姓名' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'create') {
        const memberIds = Array.isArray(args.members) ? args.members.map(m => resolveUserIdInput(m, '群成员')) : [];
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: '/api/notifications/groups',
          jsonBody: {
            title: args.title || '',
            announcement: args.announcement || '',
            memberIds,
          },
        });
      }
      const convId = cleanMcpText(args.conversationId, 64, '群聊会话 ID', true);
      if (args.action === 'update') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'PATCH',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}`,
          jsonBody: {
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.announcement !== undefined ? { announcement: args.announcement } : {}),
          },
        });
      }
      if (args.action === 'add_members') {
        const memberIds = Array.isArray(args.members) ? args.members.map(m => resolveUserIdInput(m, '新群成员')) : [];
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/members`,
          jsonBody: { memberIds, userIds: memberIds },
        });
      }
      if (args.action === 'remove_member') {
        const uid = resolveUserIdInput(args.targetMember, '待移除成员');
        return mcpInternalCaller(ctx, runtime, {
          method: 'DELETE',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/members/${uid}`,
        });
      }
      if (args.action === 'leave') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/leave`,
          jsonBody: {},
        });
      }
      if (args.action === 'dissolve') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'DELETE',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}`,
        });
      }
      fail(400, '不支持的群聊操作。');
    },
  },
  {
    name: 'chat_manage_solitaire',
    scope: 'messages:write',
    description: '在群聊中发起或参与群接龙：create（发起接龙）、add_entry（参与接龙）、update_entry（修改接龙项）、delete_entry（删除接龙项）、set_status（关闭/重开接龙）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'add_entry', 'update_entry', 'delete_entry', 'set_status'] },
        conversationId: { type: 'string', description: 'create 时必填群聊会话 ID' },
        solitaireId: { type: 'string', description: '除 create 外必填接龙 UUID' },
        entryId: { type: 'integer', description: 'update_entry / delete_entry 时必填接龙条目 ID' },
        title: { type: 'string', description: 'create 时的接龙主题' },
        description: { type: 'string', description: 'create 时的补充说明' },
        example: { type: 'string', description: 'create 时的填写示例' },
        allowMultiple: { type: 'boolean', description: '是否允许每人填多条，默认 true' },
        content: { type: 'string', description: 'add_entry / update_entry 时的接龙填写内容' },
        status: { type: 'string', enum: ['open', 'closed'], description: 'set_status 时的目标状态' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'create') {
        const convId = cleanMcpText(args.conversationId, 64, '群聊会话 ID', true);
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/solitaires`,
          jsonBody: {
            title: args.title,
            description: args.description || '',
            example: args.example || '',
            allowMultiple: args.allowMultiple !== false,
          },
        });
      }
      const solId = cleanMcpText(args.solitaireId, 64, '接龙 ID', true);
      if (args.action === 'add_entry') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/solitaires/${encodeURIComponent(solId)}/entries`,
          jsonBody: { content: args.content },
        });
      }
      if (args.action === 'update_entry') {
        const entryId = Math.trunc(Number(args.entryId));
        if (!Number.isSafeInteger(entryId) || entryId < 1) fail(400, '请提供有效的 entryId。');
        return mcpInternalCaller(ctx, runtime, {
          method: 'PATCH',
          pathname: `/api/notifications/solitaires/${encodeURIComponent(solId)}/entries/${entryId}`,
          jsonBody: { content: args.content },
        });
      }
      if (args.action === 'delete_entry') {
        const entryId = Math.trunc(Number(args.entryId));
        if (!Number.isSafeInteger(entryId) || entryId < 1) fail(400, '请提供有效的 entryId。');
        return mcpInternalCaller(ctx, runtime, {
          method: 'DELETE',
          pathname: `/api/notifications/solitaires/${encodeURIComponent(solId)}/entries/${entryId}`,
        });
      }
      if (args.action === 'set_status') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'PATCH',
          pathname: `/api/notifications/solitaires/${encodeURIComponent(solId)}`,
          jsonBody: { status: args.status },
        });
      }
      fail(400, '不支持的接龙操作。');
    },
  },
];
