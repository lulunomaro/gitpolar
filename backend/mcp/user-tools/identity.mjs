/**
 * @file       identity.mjs
 * @brief      个人工作区 MCP 领域工具 1：身份、职务上下文与在线串口状态（gitpolar_get_me）。
 */

import { db, now } from '../../store.mjs';
import { isFullSiteAdmin } from '../../core/authz.mjs';
import { getOrgUserTeamIds, isProjectManagerDuty, sortTeamRows, userLedOrgTeamIds } from '../../org-duties.mjs';
import { procurementService } from '../../procurement.mjs';
import { listUserSerialBridges } from '../../serial-bridge.mjs';

export const identityTools = [
  {
    name: 'gitpolar_get_me',
    scope: '*',
    description: '获取当前 MCP 令牌绑定的 Gitpolar 账号身份、所属组别、组长/采购等实时职务、已授予的 MCP 权限范围、可用组别列表及当前在线串口状态。开始复杂操作前建议先调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(ctx) {
      const user = ctx.user;
      const allTeams = sortTeamRows(db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name<>''").all());
      const teamMap = new Map(allTeams.map(t => [t.id, t.name]));
      const ledIds = user.agency || user.personalOnly ? [] : userLedOrgTeamIds(user.id);
      const memberIds = user.agency || user.personalOnly ? [] : getOrgUserTeamIds(user.id);
      const isStorekeeper = Boolean(db.prepare("SELECT 1 FROM pc_assignments WHERE user_id=? AND role='storekeeper' LIMIT 1").get(user.id));
      let procurementRoles = null;
      let procurementRolesError = false;
      if (ctx.scopes.has('procurement:read') || ctx.scopes.has('procurement:write')) {
        try {
          const actor = await procurementService.resolveActor(user);
          const meta = procurementService.meta(actor);
          procurementRoles = {
            procurementChief: Boolean(meta.procurementChief),
            cncManager: Boolean(meta.cncManager),
            cainiaoManager: Boolean(meta.cainiaoManager),
            projectManager: Boolean(meta.projectManager || isProjectManagerDuty(user)),
            storekeeper: isStorekeeper,
            canSeeInventory: Boolean(meta.canSeeInventory),
          };
        } catch (err) {
          procurementRolesError = true;
          console.warn('[user-mcp] resolve procurement roles failed:', err?.message || err);
        }
      }
      const webSerialSessions = ctx.scopes.has('serial:read') && !user.agency && !user.personalOnly
        ? listUserSerialBridges(user.id)
        : [];
      return {
        serverNow: now(),
        token: {
          name: ctx.tokenName,
          grantedScopes: [...ctx.scopes],
          serialWriteEnabled: ctx.scopes.has('serial:write'),
        },
        user: {
          id: user.id,
          username: user.username,
          name: user.name || user.username,
          role: user.role,
          isSiteAdminForBusiness: isFullSiteAdmin(user),
          siteAdminPanelIsolated: true,
          personalOnly: Boolean(user.personalOnly),
          bitLearner: Boolean(user.bitLearner),
          agency: Boolean(user.agency),
          company: user.company || '',
        },
        organization: {
          ledTeams: ledIds.map(id => ({ id, name: teamMap.get(id) || id })),
          memberTeams: memberIds.map(id => ({ id, name: teamMap.get(id) || id })),
          allTeams,
          procurementRoles,
          ...(procurementRolesError ? { procurementRolesError: true } : {}),
        },
        serialBridge: {
          webSessionsCount: webSerialSessions.length,
          connectedWebSessions: webSerialSessions.filter(s => s.connected),
        },
      };
    },
  },
];
