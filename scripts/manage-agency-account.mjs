import { randomBytes } from 'node:crypto';
import { createAgencyAccount, listAgencyAccounts, resetAgencyPassword, updateAgencyAccount } from '../backend/agency.mjs';

function usage() {
  console.error('用法：node scripts/manage-agency-account.mjs list');
  console.error('      node scripts/manage-agency-account.mjs create <username> [name] [company]');
  console.error('      node scripts/manage-agency-account.mjs reset-password <userId>');
  console.error('      node scripts/manage-agency-account.mjs disable <userId>');
  console.error('      node scripts/manage-agency-account.mjs enable <userId>');
}

async function readPassword() {
  if (process.stdin.isTTY) return randomBytes(18).toString('base64url').slice(0, 16);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const value = Buffer.concat(chunks).toString('utf8').replace(/[\r\n]+$/, '');
  return value || randomBytes(18).toString('base64url').slice(0, 16);
}

function id(value) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1) throw new Error('账号 ID 无效。');
  return result;
}

const [command, ...args] = process.argv.slice(2);
if (args.some(value => value === '--password' || value.startsWith('--password='))) {
  throw new Error('密码必须通过标准输入提供。');
}

try {
  if (command === 'list') {
    console.log(JSON.stringify(listAgencyAccounts(), null, 2));
  } else if (command === 'create') {
    if (!args[0]) { usage(); process.exitCode = 2; }
    else {
      const password = await readPassword();
      const account = await createAgencyAccount({username:args[0], name:args[1] || '', company:args[2] || '', password});
      console.log(JSON.stringify(account, null, 2));
    }
  } else if (command === 'reset-password') {
    const password = await readPassword();
    await resetAgencyPassword(id(args[0]), password);
    console.log(JSON.stringify({ok:true, credentialsRevoked:true}));
  } else if (command === 'disable' || command === 'enable') {
    const account = await updateAgencyAccount(id(args[0]), {enabled:command === 'enable'});
    console.log(JSON.stringify(account, null, 2));
  } else {
    usage(); process.exitCode = 2;
  }
} catch (error) {
  console.error(error?.message || '代理账号操作失败。');
  process.exitCode = error?.status ? 1 : 1;
}
