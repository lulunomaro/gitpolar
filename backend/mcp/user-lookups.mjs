/**
 * @file       user-lookups.mjs
 * @brief      个人工作区 MCP 智能标识解析辅助函数（组名 -> teamId，用户名/姓名/ID -> userId）。
 */

import { db } from '../store.mjs';
import { fail } from '../auth.mjs';
import { resolveLiveMcpUser } from './user-tokens.mjs';

export function resolveTeamIdInput(teamIdOrName, required = false) {
  const raw = String(teamIdOrName || '').trim();
  if (!raw) {
    if (required) fail(400, '请指定组别（teamId 或组名，例如“电控组”“机械组”）。');
    return '';
  }
  const byId = db.prepare("SELECT id FROM pc_teams WHERE id=? AND id<>''").get(raw);
  if (byId) return byId.id;
  const byName = db.prepare("SELECT id FROM pc_teams WHERE name=? AND id<>''").get(raw);
  if (byName) return byName.id;
  const fuzzy = db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name LIKE ?").all(`%${raw}%`);
  if (fuzzy.length === 1) return fuzzy[0].id;
  fail(404, `找不到名为「${raw}」的组别。`);
}

export function resolveUserIdInput(identifier, label = '成员') {
  if (typeof identifier === 'number' && Number.isSafeInteger(identifier) && identifier > 0) {
    const u = db.prepare('SELECT id FROM users WHERE id=?').get(identifier);
    if (!u) fail(404, `找不到 ID 为 ${identifier} 的${label}。`);
    return u.id;
  }
  const text = String(identifier || '').trim();
  if (!text) fail(400, `请指定${label}（用户 ID、用户名或姓名）。`);
  if (/^[1-9]\d*$/.test(text)) {
    const numId = Number(text);
    const byNum = db.prepare('SELECT id FROM users WHERE id=?').get(numId);
    if (byNum) return byNum.id;
  }
  const byUsername = db.prepare('SELECT id FROM users WHERE lower(username)=lower(?)').get(text);
  if (byUsername) return byUsername.id;
  const byDisplay = db.prepare('SELECT id, username, display_name FROM users WHERE display_name=?').all(text)
    .filter(r => Boolean(resolveLiveMcpUser(r.id)));
  if (byDisplay.length === 1) return byDisplay[0].id;
  if (byDisplay.length > 1) {
    fail(409, `存在多位姓名为「${text}」的成员（${byDisplay.map(r => `${r.display_name}#${r.id}(${r.username})`).join('、')}），请改用具体的 userId 或 username。`);
  }
  fail(404, `找不到标识为「${text}」的${label}，可先调用 chat_list_users 搜索成员名单。`);
}

export function resolveUserIdsArray(ids, namesOrUsernames, label = '成员') {
  const out = new Set();
  if (Array.isArray(ids)) {
    for (const item of ids) out.add(resolveUserIdInput(item, label));
  }
  if (Array.isArray(namesOrUsernames)) {
    for (const item of namesOrUsernames) out.add(resolveUserIdInput(item, label));
  }
  return [...out];
}
