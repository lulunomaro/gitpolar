import { createHash } from 'node:crypto';
import { db } from './store.mjs';
import { feishuRequest } from './feishu.mjs';

const base = process.env.FEISHU_PROCUREMENT_ROSTER_BASE_TOKEN?.trim();
const table = process.env.FEISHU_PROCUREMENT_ROSTER_TABLE_ID?.trim();
const personField = process.env.FEISHU_PROCUREMENT_PERSON_FIELD?.trim() || '人员';
const teamField = process.env.FEISHU_PROCUREMENT_TEAM_FIELD?.trim() || '车组';
const groupSource = process.env.FEISHU_PROCUREMENT_GROUP_SOURCE?.trim() || 'table';
export const rosterEnabled = Boolean(base || table || process.env.FEISHU_PROCUREMENT_GROUP_SOURCE);
let snapshot, refresh, expiresAt = 0;

function groupNames(value) {
  const values = Array.isArray(value) ? value : [value];
  return values.map(entry => typeof entry === 'string' ? entry : entry?.text).filter(s => typeof s === 'string').map(s => s.trim()).filter(Boolean);
}

// 只接受人员字段中的飞书身份标识；重名、昵称或邮箱不会授予采购权限。
export function parseRoster(records, fields) {
  const people = new Map(), teams = new Set();
  for (const {fields:row} of records) {
    const persons = row?.[fields.person];
    if (!Array.isArray(persons)) continue;
    const ids = persons.map(p => p?.id).filter(id => typeof id === 'string' && id.length);
    const groups = fields.team ? groupNames(row[fields.team]) : [];
    for (const id of ids) {
      if (!people.has(id)) people.set(id, new Set());
      for (const name of groups) { people.get(id).add(name); teams.add(name); }
    }
  }
  return {people, teams};
}

function saveTeam(name, externalId) {
  if (!name || name.length > 100) throw new Error('飞书车组名称无效。');
  const id = 'fs-' + createHash('sha256').update(externalId || name).digest('hex').slice(0,32);
  const known = db.prepare('SELECT id FROM pc_teams WHERE id=? OR name=? ORDER BY (id=?) DESC LIMIT 1').get(id,name,id);
  if (known) {
    if (externalId && known.id === id) db.prepare('UPDATE pc_teams SET name=? WHERE id=? AND name<>?').run(name,id,name);
    return known.id;
  }
  db.prepare('INSERT INTO pc_teams(id,name) VALUES(?,?)').run(id,name);
  return id;
}

async function readRoster() {
  if (!base || !table || !['department','table'].includes(groupSource)) throw new Error('请配置飞书人员表及车组来源。');
  const fields = {person:personField, team:groupSource === 'table' ? teamField : null};
  const path = 'bitable/v1/apps/' + encodeURIComponent(base) + '/tables/' + encodeURIComponent(table) + '/records/search?';
  const records = [], seen = new Set();
  let cursor;
  do {
    const params = new URLSearchParams({page_size:'500',user_id_type:'union_id'});
    if (cursor) params.set('page_token',cursor);
    const page = await feishuRequest(path + params, 'POST', {field_names:[...new Set(Object.values(fields).filter(Boolean))]}, '人员表');
    if (!Array.isArray(page?.items)) throw new Error('飞书人员表响应缺少记录。');
    records.push(...page.items);
    cursor = page.has_more ? page.page_token : null;
    if (page.has_more && (!cursor || seen.has(cursor))) throw new Error('飞书人员表分页不完整。');
    seen.add(cursor);
  } while (cursor);
  const roster = parseRoster(records,fields);
  const teamIds = new Map();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const name of roster.teams) teamIds.set(name,saveTeam(name));
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return {...roster,teamIds,departments:new Map(),memberships:new Map()};
}

async function currentRoster() {
  if (Date.now() < expiresAt) return snapshot;
  if (!refresh) refresh = readRoster().then(result => {
    snapshot = result; expiresAt = Date.now() + 60000; return result;
  }).catch(error => {
    snapshot = {error:error.status === 502 ? error.message : '无法读取飞书人员表，请核对网站应用的读取权限、表和字段。'};
    expiresAt = Date.now() + 10000;
    return snapshot;
  }).finally(() => { refresh = null; });
  return refresh;
}

async function departmentTeams(roster, subject) {
  if (!roster.memberships.has(subject)) {
    const query = '?user_id_type=union_id&department_id_type=open_department_id';
    const fetchTeams = async () => {
      const {user} = await feishuRequest('contact/v3/users/' + encodeURIComponent(subject) + query,'GET',undefined,'通讯录');
      if (!Array.isArray(user?.department_ids)) throw new Error('飞书未返回成员部门。');
      if (user.status?.is_resigned) return [];
      const result = [];
      for (const id of new Set(user.department_ids.filter(id => id && id !== '0'))) {
        if (!roster.departments.has(id)) roster.departments.set(id,
          feishuRequest('contact/v3/departments/' + encodeURIComponent(id) + query,'GET',undefined,'通讯录')
            .then(data => saveTeam(data.department?.name,id)).catch(error => {roster.departments.delete(id); throw error;}));
        result.push(await roster.departments.get(id));
      }
      return result;
    };
    roster.memberships.set(subject,fetchTeams().catch(error => {roster.memberships.delete(subject); throw error;}));
  }
  return roster.memberships.get(subject);
}

function cliMembership(user) {
  const missing = {teamIds:[],available:false,notice:'尚未同步飞书 CLI 通讯录，可先保存草稿。'};
  const rows = db.prepare('SELECT DISTINCT departments FROM feishu_directory_members').all();
  if (!rows.length) return missing;
  const names = row => (row?.departments || '').split('、').map(name => name.trim()).filter(Boolean);
  const groups = new Map();
  // 首位组员登录前，网站管理员就可以给已同步的组任命组长。
  for (const name of new Set(rows.flatMap(names))) groups.set(name,saveTeam(name));
  const member = db.prepare('SELECT departments FROM feishu_directory_members WHERE user_id=?').get(user.id);
  const teamIds = names(member).map(name => groups.get(name));
  return {teamIds, available:true, notice:teamIds.length ? '' : '飞书 CLI 通讯录中尚无你的分组，可先保存草稿，请管理员核对归属。'};
}

export async function procurementMembership(user) {
  if (user?.bitLearner) {
    const teamIds = db.prepare("SELECT team_id FROM org_team_members WHERE user_id=? AND team_id<>'' ORDER BY team_id").all(user.id).map(r => r.team_id);
    return { teamIds, available: true, notice: teamIds.length ? '' : '当前学习队员账号尚未分配所属车组，可先保存草稿，请联系管理员分配车组。' };
  }
  if (groupSource === 'cli') return cliMembership(user);
  if (!rosterEnabled) return null;
  const roster = await currentRoster();
  if (roster.error) return {teamIds:[],available:false,notice:roster.error};
  const identity = db.prepare(`SELECT s.union_id,s.tenant_key FROM feishu_login_subjects s JOIN (
    SELECT tenant_key,open_id FROM feishu_identities WHERE user_id=?
    UNION SELECT tenant_key,open_id FROM personal_workspaces WHERE user_id=?
  ) me ON me.tenant_key=s.tenant_key AND me.open_id=s.open_id`).get(user.id,user.id);
  const tenants = (process.env.FEISHU_ALLOWED_TENANTS || '').split(',').map(value=>value.trim()).filter(Boolean);
  const subject = identity && (!tenants.length || tenants.includes(identity.tenant_key)) ? identity.union_id : null;
  if (!subject) return {teamIds:[],available:true,notice:'请用团队飞书账号重新登录，以匹配采购人员身份。'};
  let teamIds;
  try {
    teamIds = groupSource === 'department' ? await departmentTeams(roster,subject) :
      [...(roster.people.get(subject) || [])].map(name => roster.teamIds.get(name));
  } catch {
    return {teamIds:[],available:false,notice:'无法读取该成员的飞书部门，请检查应用的通讯录权限和可见范围。'};
  }
  return {teamIds,available:true,notice:teamIds.length ? '' : '飞书中尚未找到你的所属组。'};
}
