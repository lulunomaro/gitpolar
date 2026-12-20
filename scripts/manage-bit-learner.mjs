#!/usr/bin/env node
import {
  createBitLearnerAccount,
  generateBitLearnerPassword,
  listAssignableBitTeams,
  listBitLearnerAccounts,
  resetBitLearnerPassword,
  updateBitLearnerAccount,
} from '../backend/bit-learner.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 0) args[token.slice(2, eq)] = token.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) args[token.slice(2)] = argv[++i];
      else args[token.slice(2)] = true;
    } else {
      args._.push(token);
    }
  }
  return args;
}

function usage() {
  console.log(`用法：
  node scripts/manage-bit-learner.mjs list
  node scripts/manage-bit-learner.mjs teams
  node scripts/manage-bit-learner.mjs create --username <账号> [--name <姓名>] [--student-no <学号>] [--note <备注>] [--teams <mechanical,embedded>] [--password <密码>]
  node scripts/manage-bit-learner.mjs update <userId> [--name <姓名>] [--student-no <学号>] [--note <备注>] [--teams <mechanical>]
  node scripts/manage-bit-learner.mjs disable <userId>
  node scripts/manage-bit-learner.mjs enable <userId>
  node scripts/manage-bit-learner.mjs reset-password <userId> [--password <新密码>]
`);
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0] || 'list';

try {
  if (cmd === 'list') {
    console.log(JSON.stringify({ accounts: listBitLearnerAccounts() }, null, 2));
  } else if (cmd === 'teams') {
    console.log(JSON.stringify({ teams: listAssignableBitTeams() }, null, 2));
  } else if (cmd === 'create') {
    const generated = !args.password;
    const password = generated ? generateBitLearnerPassword(12) : String(args.password);
    const account = await createBitLearnerAccount({
      username: args.username,
      name: args.name || '',
      studentNo: args['student-no'] || args.studentNo || '',
      note: args.note || '',
      teamIds: args.teams || [],
      password,
    });
    console.log(JSON.stringify({ account, ...(generated ? { generatedPassword: password } : {}) }, null, 2));
  } else if (cmd === 'update') {
    const id = Number(args._[1] || args.id);
    const patch = {};
    if (args.name !== undefined) patch.name = String(args.name);
    if (args['student-no'] !== undefined || args.studentNo !== undefined) patch.studentNo = String(args['student-no'] ?? args.studentNo);
    if (args.note !== undefined) patch.note = String(args.note);
    if (args.teams !== undefined) patch.teamIds = String(args.teams);
    console.log(JSON.stringify({ account: await updateBitLearnerAccount(id, patch) }, null, 2));
  } else if (cmd === 'disable') {
    const id = Number(args._[1] || args.id);
    console.log(JSON.stringify({ account: await updateBitLearnerAccount(id, { enabled: false }) }, null, 2));
  } else if (cmd === 'enable') {
    const id = Number(args._[1] || args.id);
    console.log(JSON.stringify({ account: await updateBitLearnerAccount(id, { enabled: true }) }, null, 2));
  } else if (cmd === 'reset-password') {
    const id = Number(args._[1] || args.id);
    const generated = !args.password;
    const password = generated ? generateBitLearnerPassword(12) : String(args.password);
    const result = await resetBitLearnerPassword(id, password);
    console.log(JSON.stringify({ ...result, ...(generated ? { generatedPassword: password } : {}) }, null, 2));
  } else {
    usage();
    process.exit(1);
  }
} catch (error) {
  console.error(error?.message || String(error));
  process.exit(1);
}
