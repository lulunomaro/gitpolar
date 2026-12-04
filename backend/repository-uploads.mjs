import { posix } from 'node:path';
import { fail } from './auth.mjs';
import { branchOverview, commitFiles, filePath, git, lfsPointer, ZERO } from './git.mjs';
import { verifyWebPointer, webLfsPointer } from './lfs.mjs';

export const uploadLimits = { files: 10, fileBytes: 16 * 1024 ** 2, totalBytes: 32 * 1024 ** 2 };
const requestLimit = uploadLimits.totalBytes + 64 * 1024; // multipart framing and form fields

async function readForm(req) {
  const type = req.headers['content-type'] || '';
  if (!/^multipart\/form-data\s*;/i.test(type)) fail(415, '请通过文件选择器上传文件。');
  if (Number(req.headers['content-length']) > requestLimit) fail(413, '上传内容过大。');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > requestLimit) { req.resume(); fail(413, '上传内容过大。'); }
    chunks.push(chunk);
  }
  try { return await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': type } }).formData(); }
  catch { fail(400, '文件上传表单不完整。'); }
}

function uploadPath(directory, name) {
  if (!name || name.includes('/')) fail(400, '文件名无效。');
  const path = filePath(directory ? `${directory}/${name}` : name);
  if (Buffer.byteLength(path) > 1024 || /[\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some(part => /^\.git$/i.test(part) || Buffer.byteLength(part) > 255)) fail(400, '仓库文件路径无效。');
  return path;
}

export async function uploadRepositoryFiles(req, repo, user) {
  if (repo.kind === 'album') fail(409, '请在相册的「照片投稿」里上传照片。');
  const form = await readForm(req);
  const branch = form.get('branch'), expected = form.get('expectedHead');
  const directory = filePath(form.get('directory') ?? '', true);
  const message = form.get('message'), selected = form.getAll('files');
  if (typeof branch !== 'string' || !branch || typeof expected !== 'string' || !/^[0-9a-f]{40}$/.test(expected))
    fail(400, '请选择分支并提供页面上显示的提交版本。');
  if (typeof message !== 'string' || !message.trim() || message.length > 300) fail(400, '请填写 1–300 字的提交说明。');
  if (!selected.length || selected.length > uploadLimits.files || selected.some(f => !(f instanceof File)))
    fail(400, `请一次选择 1–${uploadLimits.files} 个文件。`);
  if (selected.some(f => f.size > uploadLimits.fileBytes) || selected.reduce((n,f) => n + f.size, 0) > uploadLimits.totalBytes)
    fail(413, '文件超过网页上传限制，请分批上传或使用 Git LFS。');
  const paths = selected.map(file => uploadPath(directory, file.name));
  if (new Set(paths).size !== paths.length) fail(400, '本次选择的文件重名。');
  const {branches,defaultBranch} = await branchOverview(repo);
  const parent = branches.find(b => b.name === branch)?.oid;
  if ((parent || ZERO) !== expected || (!parent && (branches.length || branch !== defaultBranch)))
    fail(409, '目标分支已变更，请刷新后重新选择文件。');

  const files = selected.map((file,i) => {
    const path = paths[i];
    return { path, async prepareBlob(env) {
      if (parent) {
        const entry = await git(repo.name, ['ls-tree','-z',parent,'--',path], {env:{...env,GIT_LITERAL_PATHSPECS:'1'}});
        if (entry && !/^100(?:644|755) blob /.test(entry)) fail(409, '目标路径不是普通文件：'+path);
        if (entry.startsWith('100755 ')) this.mode = '100755';
      }
      const attributes = await git(repo.name, ['check-attr','--cached','-z','filter','--',path], {env});
      const bytes = Buffer.from(await file.arrayBuffer());
      let content = bytes;
      if (attributes.split('\0')[2] === 'lfs') content = await webLfsPointer(repo,bytes);
      else {
        const pointer = lfsPointer(bytes);
        if (pointer) await verifyWebPointer(repo,pointer);
      }
      return (await git(repo.name, ['hash-object','-w','--stdin'], {input:content})).trim();
    }};
  });
  // Git reads attributes from the staged tree, including an attributes file in this very batch.
  files.sort((a,b) => Number(posix.basename(b.path) === '.gitattributes') - Number(posix.basename(a.path) === '.gitattributes'));
  const oid = await commitFiles(repo,user,branch,files,message.trim(),parent || null);
  return {oid,branch,paths};
}
