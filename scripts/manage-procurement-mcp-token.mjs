import { db } from '../backend/store.mjs';
import {
  MCP_ENDPOINT_PATH, MCP_SCOPES, createProcurementMcpToken, deleteProcurementMcpToken,
  listProcurementMcpAudit, listProcurementMcpTokens, updateProcurementMcpToken,
} from '../backend/procurement-mcp.mjs';

function usage() {
  console.error('用法：');
  console.error('  node scripts/manage-procurement-mcp-token.mjs list');
  console.error('  node scripts/manage-procurement-mcp-token.mjs create --user <userId|username> --name <name> [--scopes procurement:read,...] [--teams mechanical,...] [--expires-days 90]');
  console.error('  node scripts/manage-procurement-mcp-token.mjs disable <tokenId>');
  console.error('  node scripts/manage-procurement-mcp-token.mjs enable <tokenId>');
  console.error('  node scripts/manage-procurement-mcp-token.mjs regenerate <tokenId>');
  console.error('  node scripts/manage-procurement-mcp-token.mjs revoke <tokenId>');
  console.error('  node scripts/manage-procurement-mcp-token.mjs audit [--limit 20]');
  console.error('可用 scopes：' + MCP_SCOPES.map(s => s.id).join(', '));
}

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq > 0) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
    } else {
      flags[token.slice(2)] = args[i + 1] ?? '';
      i++;
    }
  }
  return flags;
}

function resolveUserId(raw) {
  if (!raw) throw new Error('必须提供 --user <userId|username>。');
  if (/^[1-9][0-9]*$/.test(raw)) return Number(raw);
  const row = db.prepare('SELECT id FROM users WHERE lower(username)=lower(?)').get(raw);
  if (!row) throw new Error(`找不到用户：${raw}`);
  return row.id;
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'list') {
    console.log(JSON.stringify(listProcurementMcpTokens(), null, 2));
  } else if (command === 'create') {
    const flags = parseFlags(rest);
    const userId = resolveUserId(flags.user);
    const scopes = flags.scopes ? flags.scopes.split(',').map(v => v.trim()).filter(Boolean) : ['procurement:read'];
    const teamIds = flags.teams ? flags.teams.split(',').map(v => v.trim()).filter(Boolean) : [];
    const expiresInDays = flags['expires-days'] ? Number(flags['expires-days']) : undefined;
    const created = createProcurementMcpToken({ userId, name: flags.name, scopes, teamIds, expiresInDays });
    console.log(JSON.stringify({ endpointPath: MCP_ENDPOINT_PATH, ...created }, null, 2));
  } else if (command === 'disable' || command === 'enable') {
    console.log(JSON.stringify(updateProcurementMcpToken(rest[0], { enabled: command === 'enable' }), null, 2));
  } else if (command === 'regenerate') {
    const tokenRecord = updateProcurementMcpToken(rest[0], { regenerateToken: true });
    console.log(JSON.stringify({ endpointPath: MCP_ENDPOINT_PATH, tokenRecord, plaintextToken: tokenRecord.plaintextToken }, null, 2));
  } else if (command === 'revoke') {
    console.log(JSON.stringify(deleteProcurementMcpToken(rest[0]), null, 2));
  } else if (command === 'audit') {
    const flags = parseFlags(rest);
    console.log(JSON.stringify(listProcurementMcpAudit(flags.limit || 20), null, 2));
  } else {
    usage();
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error?.message || '采购 MCP 令牌操作失败。');
  process.exitCode = 1;
}
