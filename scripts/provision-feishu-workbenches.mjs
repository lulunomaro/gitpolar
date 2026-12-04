import { json } from 'node:stream/consumers';
import { readFile } from 'node:fs/promises';
import '../backend/feishu.mjs';
import { provisionDirectory } from '../backend/feishu-directory.mjs';
import { personalWorkspacesEnabled } from '../backend/config.mjs';
import { ownerDirectory } from '../backend/workbench.mjs';

const path = process.argv[2];
if (!personalWorkspacesEnabled || !path) throw new Error('启用个人工作台后，请指定飞书通讯录快照文件。');
const snapshot = path === '-' ? await json(process.stdin) : JSON.parse(await readFile(path,'utf8'));
const result = provisionDirectory(snapshot);
for (const id of result.workspaces) await ownerDirectory(id);
console.log(JSON.stringify({members:result.members,created:result.created,workspaces:result.workspaces.length}));
