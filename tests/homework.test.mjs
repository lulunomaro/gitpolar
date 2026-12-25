import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

async function startFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-homework-'));
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    execArgv: [],
    silent: true,
    windowsHide: true,
    env: {
      ...process.env,
      DATA_DIR: dir,
      WORKSPACE_NAME: 'polar-lab',
      APP_ORIGIN_ALIASES: '',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      FEISHU_PROCUREMENT_GROUP_SOURCE: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
  });
  let errors = '';
  child.stderr.on('data', (b) => { errors += b; });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.send('stop');
    else if (child.exitCode === null) child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const origin = await Promise.race([
    once(child, 'message').then(([v]) => v),
    exited.then(() => { throw new Error(errors || 'fixture exited early'); }),
  ]);

  const cookies = {};
  async function call(user, path, { method = 'GET', data, status = 200, raw = false, headers: extraHeaders = {} } = {}) {
    const res = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(user && cookies[user] ? { Cookie: cookies[user] } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    if (user && res.headers.has('set-cookie')) {
      cookies[user] = res.headers.get('set-cookie').split(';')[0];
    }
    if (raw) {
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(res.status, status, `${user || 'anon'} ${method} ${path} expected ${status}, got ${res.status}`);
      return { status: res.status, headers: res.headers, buffer: buf };
    }
    const text = await res.text();
    let value = text;
    try { value = JSON.parse(text); } catch {}
    assert.equal(res.status, status, `${user || 'anon'} ${method} ${path} expected ${status}, got ${res.status}: ${text}`);
    return { status: res.status, headers: res.headers, value };
  }

  async function uploadFile(user, path, fields, fileName, content, status = 201) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields || {})) {
      form.append(k, String(v));
    }
    form.append('file', new Blob([content]), fileName);
    const res = await fetch(origin + path, {
      method: 'POST',
      headers: {
        Origin: origin,
        ...(user && cookies[user] ? { Cookie: cookies[user] } : {}),
      },
      body: form,
    });
    const text = await res.text();
    let value = text;
    try { value = JSON.parse(text); } catch {}
    assert.equal(res.status, status, `${user} upload ${fileName} expected ${status}, got ${res.status}: ${text}`);
    return { status: res.status, headers: res.headers, value };
  }

  return { dir, origin, call, uploadFile };
}

test('homework 5-module file-submission workflow: no templates/online quizzes, multi-format uploads & previews, approval, grading dispatch, tasks sync, stats & exports', { timeout: 90000 }, async (t) => {
  const { dir, call, uploadFile } = await startFixture(t);
  const password = 'homework-integration-password';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '总管理员', password }, status: 201 });
  const userSpecs = [
    ['ctrllead', '电控组长', 'writer'],
    ['mechlead', '机械组长', 'writer'],
    ['alice', '电控小王', 'reader'],
    ['bob', '电控小李', 'reader'],
    ['charlie', '电控未交同学', 'reader'],
    ['grader1', '电控学长批改员', 'writer'],
    ['mechmem', '机械组员', 'reader'],
  ];
  const ids = {};
  for (const [username, name, role] of userSpecs) {
    const u = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    ids[username] = u.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  // Seed canonical teams, leaders & team memberships in SQLite
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  const at = new Date().toISOString();
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('mechanical', '机械组');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('embedded', '电控组');
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.ctrllead, at);
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('mechanical', ?, ?)").run(ids.mechlead, at);
    for (const uname of ['ctrllead', 'alice', 'bob', 'charlie', 'grader1']) {
      db.prepare("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids[uname], at);
    }
    for (const uname of ['mechlead', 'mechmem']) {
      db.prepare("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('mechanical', ?, ?)").run(ids[uname], at);
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // 1. Verify /api/session exposes homework capability, runtime has no file size limits, and HTML page loads without exam editor CSS
  const sess = (await call('alice', '/api/session')).value;
  assert.equal(sess.capabilities.homework, true);
  const runtimeInfo = (await call('alice', '/api/homework/runtime')).value;
  assert.equal(runtimeInfo.limits.maxFileBytes, null);
  assert.equal(runtimeInfo.limits.maxSubmissionTotalFileBytes, null);
  assert.equal(runtimeInfo.limits.maxAssetBytes, null);
  const pageRes = await call('alice', '/homework/', { raw: true });
  const html = pageRes.buffer.toString('utf8');
  assert.match(html, /data-ui-page="homework"/);
  assert.doesNotMatch(html, /\/exams\/editor\.css/);
  assert.match(pageRes.headers.get('content-security-policy') || '', /media-src 'self' blob:/);

  // 2. Strict 5-tab permission gates for regular members before task dispatch
  await call('alice', '/api/homework/publish-center', { status: 403 });
  await call('alice', '/api/homework/approval-center', { status: 403 });
  await call('alice', '/api/homework/grading-center', { status: 403 });
  await call('alice', '/api/homework/stats-center', { status: 403 });
  await call('alice', '/api/homework', { method: 'POST', data: { title: '非法创建' }, status: 403 });
  await call('grader1', '/api/homework/grading-center', { status: 403 });

  // 3. Group leader scoping, track/team consistency & online quiz types rejected
  await call('ctrllead', '/api/homework', {
    method: 'POST',
    data: { title: '越权机械作业', track: 'mechanical', teamId: 'mechanical' },
    status: 403,
  });
  await call('admin', '/api/homework', {
    method: 'POST',
    data: { title: '组别错配作业', track: 'embedded', teamId: 'mechanical' },
    status: 400,
  });

  // Online quiz types (single_choice / code / short_answer) must be rejected
  await call('ctrllead', '/api/homework', {
    method: 'POST',
    data: {
      title: '非法在线选择题作业',
      track: 'embedded',
      teamId: 'embedded',
      questions: [{ type: 'single_choice', title: '选择题', points: 50, config: { options: ['A', 'B'] } }],
    },
    status: 400,
  });
  await call('ctrllead', '/api/homework', {
    method: 'POST',
    data: {
      title: '非法在线编程题作业',
      track: 'embedded',
      teamId: 'embedded',
      questions: [{ type: 'code', title: '在线编程题', points: 100 }],
    },
    status: 400,
  });

  // Admin creates an all-team homework directly without any template field -> auto creates file deliverable
  const allHwRes = (await call('admin', '/api/homework', {
    method: 'POST',
    data: { title: '全队通用文件作业', track: 'all', scope: 'all', status: 'published' },
    status: 201,
  })).value;
  assert.equal(allHwRes.homework.track, 'all');
  assert.equal(allHwRes.homework.status, 'published');
  assert.equal(allHwRes.questions.length, 1);
  assert.equal(allHwRes.questions[0].type, 'file_upload');
  assert.equal(allHwRes.questions[0].config.preset, 'all');

  // ctrllead creates an embedded draft homework with 2 file deliverables (code/model + media)
  const createdRes = (await call('ctrllead', '/api/homework', {
    method: 'POST',
    data: {
      title: '电控第1周：源码、结构件与实测视频作业',
      description: '请提交 .c / .py 源码、SolidWorks 零件模型以及实测图片与演示视频。',
      track: 'embedded',
      teamId: 'embedded',
      scope: 'team_only',
      dueDate: '2026-12-30',
      dueTime: '23:59',
      allowLate: true,
      allowResubmit: true,
      showScoreAfterGrade: true,
      questions: [
        {
          type: 'file_upload',
          title: '源码与模型文件（C / Python / SW）',
          prompt: '请上传 .c / .h / .py 源码与 .sldprt 模型文件。',
          points: 60,
          config: { preset: 'all', maxFiles: 10, gradingRubric: '源码清晰 30 分，结构合理 30 分' },
        },
        {
          type: 'file_upload',
          title: '实测图片与演示视频',
          prompt: '请上传运行截图（PNG/JPG）与实测视频（MP4）。',
          points: 40,
          config: { preset: 'media', maxFiles: 5, gradingRubric: '画面清晰、实测现象完整' },
        },
      ],
    },
    status: 201,
  })).value;
  const hwId = createdRes.homework.id;
  const [qFiles, qMedia] = createdRes.questions;
  assert.equal(createdRes.homework.status, 'draft');
  assert.equal(createdRes.homework.totalPoints, 100);

  // Adding a non-file question via POST /questions is also rejected
  await call('ctrllead', `/api/homework/${hwId}/questions`, {
    method: 'POST',
    data: { type: 'short_answer', title: '在线简答题', points: 10 },
    status: 400,
  });

  // Upload a homework-level reference PDF asset
  const refAsset = (await uploadFile('ctrllead', `/api/homework/${hwId}/assets`, {}, 'task_guide.pdf', '%PDF-1.4 guide')).value.asset;
  assert.equal(refAsset.name, 'task_guide.pdf');

  // While draft, regular member cannot see or start it
  await call('alice', `/api/homework/${hwId}`, { status: 403 });
  await call('alice', `/api/homework/${hwId}/start`, { method: 'POST', data: {}, status: 403 });

  // Publish homework and notify embedded members
  const pubRes = (await call('ctrllead', `/api/homework/${hwId}/status`, {
    method: 'POST',
    data: { status: 'published', notifyMembers: true },
  })).value;
  assert.equal(pubRes.homework.status, 'published');

  // Verify mechmem STILL cannot view or start embedded team_only homework
  await call('mechmem', `/api/homework/${hwId}`, { status: 403 });
  await call('mechmem', `/api/homework/${hwId}/start`, { method: 'POST', data: {}, status: 403 });
  await call('mechlead', `/api/homework/${hwId}/submissions`, { status: 403 });

  // Alice downloads reference asset & uploads C, Python, SolidWorks, PNG image & MP4 video!
  const refDl = await call('alice', `/api/homework/${hwId}/assets/${refAsset.id}`, { raw: true });
  assert.equal(refDl.buffer.toString('utf8'), '%PDF-1.4 guide');

  const aliceStart = (await call('alice', `/api/homework/${hwId}/start`, { method: 'POST', data: {} })).value;
  const aliceSubId = aliceStart.submission.id;
  assert.equal(aliceStart.submission.status, 'draft');

  // Dangerous executable upload blocked
  await uploadFile('alice', `/api/homework/submissions/${aliceSubId}/files`, { questionId: qFiles.id }, 'bad.exe', 'MZ', 400);
  // Valid .c, .py, .sldprt, .png, .mp4 uploads ALL succeed!
  const cFile = (await uploadFile('alice', `/api/homework/submissions/${aliceSubId}/files`, { questionId: qFiles.id }, 'pwm.c', 'int main(void){return 0;}\n')).value.file;
  const pyFile = (await uploadFile('alice', `/api/homework/submissions/${aliceSubId}/files`, { questionId: qFiles.id }, 'pid_sim.py', 'print("PID OK")\n')).value.file;
  const swFile = (await uploadFile('alice', `/api/homework/submissions/${aliceSubId}/files`, { questionId: qFiles.id }, 'bracket.sldprt', 'SW-PART-BIN-DATA')).value.file;
  const imgFile = (await uploadFile('alice', `/api/homework/submissions/${aliceSubId}/files`, { questionId: qMedia.id }, 'scope.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).value.file;
  const vidFile = (await uploadFile('alice', `/api/homework/submissions/${aliceSubId}/files`, { questionId: qMedia.id }, 'demo.mp4', Buffer.from('00000018ftypmp42DEMO_VIDEO_BYTES'))).value.file;

  assert.equal(cFile.category, 'c');
  assert.equal(cFile.previewKind, 'text');
  assert.equal(pyFile.category, 'python');
  assert.equal(pyFile.previewKind, 'text');
  assert.equal(swFile.category, 'cad');
  assert.equal(imgFile.category, 'image');
  assert.equal(imgFile.previewKind, 'image');
  assert.equal(vidFile.category, 'video');
  assert.equal(vidFile.previewKind, 'video');

  // Verify inline image preview, HTTP Range video streaming (206), and text source preview
  const imgInline = await call('alice', imgFile.previewUrl, { raw: true });
  assert.equal(imgInline.headers.get('content-type'), 'image/png');
  assert.match(imgInline.headers.get('content-disposition') || '', /^inline;/);

  const vidRange = await call('alice', vidFile.previewUrl, { raw: true, status: 206, headers: { Range: 'bytes=0-7' } });
  assert.equal(vidRange.headers.get('content-type'), 'video/mp4');
  assert.match(vidRange.headers.get('content-range') || '', /^bytes 0-7\//);
  assert.equal(vidRange.buffer.byteLength, 8);

  const pyPreview = (await call('alice', pyFile.previewUrl)).value;
  assert.equal(pyPreview.text, 'print("PID OK")\n');
  assert.equal(pyPreview.truncated, false);

  // Old online code judge endpoint is removed (404)
  await call('alice', `/api/homework/submissions/${aliceSubId}/code/run`, {
    method: 'POST',
    data: { questionId: qFiles.id, language: 'python', code: 'print(1)' },
    status: 404,
  });

  await call('alice', `/api/homework/submissions/${aliceSubId}/answers/${qFiles.id}`, { method: 'PUT', data: { answer: { text: '已附 pwm.c、pid_sim.py 与 bracket.sldprt' } } });
  await call('alice', `/api/homework/submissions/${aliceSubId}/answers/${qMedia.id}`, { method: 'PUT', data: { answer: { text: '已附实测示波器截图与演示视频' } } });

  const aliceSubmitted1 = (await call('alice', `/api/homework/submissions/${aliceSubId}/submit`, { method: 'POST', data: {} })).value;
  assert.equal(aliceSubmitted1.submission.status, 'submitted');
  assert.equal(aliceSubmitted1.submission.reviewStatus, 'pending_approval');
  assert.equal(aliceSubmitted1.submission.revision, 1);

  // Alice withdraws & resubmits (revision 2)
  const aliceWithdrawn = (await call('alice', `/api/homework/submissions/${aliceSubId}/withdraw`, { method: 'POST', data: {} })).value;
  assert.equal(aliceWithdrawn.submission.status, 'draft');
  const aliceSubmitted2 = (await call('alice', `/api/homework/submissions/${aliceSubId}/submit`, { method: 'POST', data: {} })).value;
  assert.equal(aliceSubmitted2.submission.revision, 2);
  assert.equal(aliceSubmitted2.submission.reviewStatus, 'pending_approval');

  // Bob submits, gets rejected by ctrllead, uploads missing files and resubmits
  const bobSubId = (await call('bob', `/api/homework/${hwId}/start`, { method: 'POST', data: {} })).value.submission.id;
  await call('bob', `/api/homework/submissions/${bobSubId}/answers/${qFiles.id}`, { method: 'PUT', data: { answer: { text: '先交说明' } } });
  await call('bob', `/api/homework/submissions/${bobSubId}/submit`, { method: 'POST', data: {} });

  const rejRes = (await call('ctrllead', `/api/homework/${hwId}/submissions/${bobSubId}/approve`, {
    method: 'POST',
    data: { decision: 'rejected', note: '请补充上传源码与模型文件' },
  })).value;
  assert.equal(rejRes.submission.reviewStatus, 'rejected');

  await uploadFile('bob', `/api/homework/submissions/${bobSubId}/files`, { questionId: qFiles.id }, 'bob_pwm.c', '// fixed');
  const bobResub = (await call('bob', `/api/homework/submissions/${bobSubId}/submit`, { method: 'POST', data: {} })).value;
  assert.equal(bobResub.submission.reviewStatus, 'pending_approval');
  assert.equal(bobResub.submission.revision, 2);

  // 4. Approval Center: ctrllead approves Alice (single) and Bob (batch)
  const appCenter = (await call('ctrllead', '/api/homework/approval-center')).value;
  assert.equal(appCenter.permissions.approvalPendingCount, 2);

  await call('ctrllead', `/api/homework/${hwId}/submissions/${aliceSubId}/approve`, {
    method: 'POST',
    data: { decision: 'approved', note: '材料齐全' },
  });
  const batchRes = (await call('ctrllead', `/api/homework/${hwId}/submissions/approve-batch`, {
    method: 'POST',
    data: { submissionIds: [bobSubId], note: '补充后通过' },
  })).value;
  assert.equal(batchRes.approvedCount, 1);

  // 5. Grading Task Dispatch & Task Center Integration
  await call('ctrllead', `/api/homework/${hwId}/grading-assignments`, {
    method: 'POST',
    data: { assigneeId: ids.mechmem, mode: 'by_submission', submissionIds: [aliceSubId] },
    status: 403,
  });
  await call('ctrllead', `/api/homework/${hwId}/grading-assignments`, {
    method: 'POST',
    data: { assigneeId: ids.alice, mode: 'by_submission', submissionIds: [aliceSubId] },
    status: 400,
  });

  const assign1 = (await call('ctrllead', `/api/homework/${hwId}/grading-assignments`, {
    method: 'POST',
    data: {
      assigneeId: ids.grader1,
      mode: 'by_submission',
      submissionIds: [aliceSubId],
      priority: 'high',
      dueDate: '2026-12-31',
      dueTime: '22:00',
      note: '请认真审阅源码与实测视频',
    },
    status: 201,
  })).value.assignment;
  assert.equal(assign1.totalCount, 2);
  assert.ok(assign1.taskNumber >= 1);
  assert.equal(assign1.linkUrl, `/homework/#/grading-task/${assign1.id}`);

  // Duplicate pair dispatch is rejected with 409
  await call('ctrllead', `/api/homework/${hwId}/grading-assignments`, {
    method: 'POST',
    data: { assigneeId: ids.grader1, mode: 'mixed', pairs: [{ submissionId: aliceSubId, questionId: qFiles.id }] },
    status: 409,
  });

  // Verify synced task in /api/tasks & manual mutation blocked (409)
  const graderTasksRes = (await call('grader1', '/api/tasks?scope=mine')).value;
  const linkedTask = graderTasksRes.tasks.find((task) => task.number === assign1.taskNumber);
  assert.ok(linkedTask, 'homework grading task should appear in /api/tasks');
  assert.equal(linkedTask.externalSource, 'homework_grading');
  assert.equal(linkedTask.canCompleteWhole, false);
  await call('grader1', `/api/tasks/${assign1.taskNumber}`, {
    method: 'POST',
    data: { action: 'toggle_my_part' },
    status: 409,
  });

  // grader1 unlocks /grading-center (grader mode) while blocked from publish/approval/stats
  const gCenter = (await call('grader1', '/api/homework/grading-center')).value;
  assert.equal(gCenter.roleMode, 'grader');
  assert.equal(gCenter.myGradingTasks.length, 1);
  await call('grader1', '/api/homework/publish-center', { status: 403 });
  await call('grader1', '/api/homework/approval-center', { status: 403 });
  await call('grader1', '/api/homework/stats-center', { status: 403 });

  // grader1 can download & preview Alice's files, CANNOT grade Bob's unassigned submission
  const dlByGrader = await call('grader1', `/api/homework/files/${cFile.id}`, { raw: true });
  assert.equal(dlByGrader.buffer.toString('utf8'), 'int main(void){return 0;}\n');
  const previewByGrader = (await call('grader1', cFile.previewUrl)).value;
  assert.match(previewByGrader.text, /int main/);
  await call('grader1', `/api/homework/grading-tasks/${assign1.id}/grade`, {
    method: 'PUT',
    data: { items: [{ submissionId: bobSubId, questionId: qFiles.id, score: 50, note: '越权' }] },
    status: 403,
  });

  // grader1 grades Alice's qFiles (57/60) and qMedia (38/40) -> Alice total = 95!
  const gradedTask = (await call('grader1', `/api/homework/grading-tasks/${assign1.id}/grade`, {
    method: 'PUT',
    data: {
      items: [
        { submissionId: aliceSubId, questionId: qFiles.id, score: 57, note: '源码与模型规范' },
        { submissionId: aliceSubId, questionId: qMedia.id, score: 38, note: '演示视频清晰' },
      ],
    },
  })).value;
  assert.equal(gradedTask.assignment.status, 'completed');
  assert.equal(gradedTask.assignment.completedCount, 2);

  // Verify linked /tasks/ task auto-completed!
  const taskDetailAfter = (await call('grader1', `/api/tasks/${assign1.taskNumber}`)).value.task;
  assert.equal(taskDetailAfter.status, 'completed');

  // Verify Alice can see her graded score (95/100) and feedback
  const aliceAfter = (await call('alice', `/api/homework/submissions/${aliceSubId}`)).value;
  assert.equal(aliceAfter.submission.gradingStatus, 'graded');
  assert.equal(aliceAfter.submission.totalScore, 95);
  assert.equal(aliceAfter.answers[qFiles.id].graderNote, '源码与模型规范');

  // Dispatch another task for charlie (grading Bob's qMedia) then cancel it -> verify revoke access when no tasks remain
  const assign2 = (await call('ctrllead', `/api/homework/${hwId}/grading-assignments`, {
    method: 'POST',
    data: { assigneeId: ids.charlie, mode: 'mixed', pairs: [{ submissionId: bobSubId, questionId: qMedia.id }] },
    status: 201,
  })).value.assignment;
  assert.equal((await call('charlie', '/api/homework/grading-center')).value.roleMode, 'grader');
  await call('ctrllead', `/api/homework/${hwId}/grading-assignments/${assign2.id}`, { method: 'DELETE' });
  await call('charlie', '/api/homework/grading-center', { status: 403 });

  // Leader directly grades Bob's submission
  const bobGraded = (await call('ctrllead', `/api/homework/${hwId}/submissions/${bobSubId}/grade`, {
    method: 'PUT',
    data: { scores: { [qFiles.id]: 42, [qMedia.id]: 20 }, notes: { [qFiles.id]: '补交规范' }, graderComment: '整体良好', markGraded: true },
  })).value;
  assert.equal(bobGraded.submission.totalScore, 62);

  // 6. Stats Center, Missing Members & CSV/ZIP Exports
  const statsCenter = (await call('ctrllead', '/api/homework/stats-center')).value;
  const hwStat = statsCenter.managedHomeworks.find((h) => h.id === hwId);
  assert.ok(hwStat);
  assert.equal(hwStat.stats.submittedCount, 2);
  assert.equal(hwStat.stats.expectedCount, 4);
  assert.equal(hwStat.stats.missingCount, 2);
  assert.equal(hwStat.stats.avgScore, 78.5);
  assert.equal(hwStat.stats.maxScore, 95);
  assert.equal(hwStat.stats.minScore, 62);

  const subOverview = (await call('ctrllead', `/api/homework/${hwId}/submissions`)).value;
  assert.ok(subOverview.missingMembers.some((m) => m.username === 'charlie'));

  const csvRes = await call('ctrllead', `/api/homework/${hwId}/stats.csv`, { raw: true });
  const csvText = csvRes.buffer.toString('utf8');
  assert.ok(csvText.startsWith('\uFEFF'));
  assert.match(csvText, /电控小王/);
  assert.match(csvText, /电控未交同学/);
  assert.match(csvText, /未提交/);
  assert.doesNotMatch(csvText, /客观分/);

  const zipRes = await call('ctrllead', `/api/homework/${hwId}/submissions.zip`, { raw: true });
  assert.equal(zipRes.buffer.subarray(0, 2).toString('ascii'), 'PK');

  // Duplicate & Delete cleanup
  const dup = (await call('ctrllead', `/api/homework/${hwId}/duplicate`, { method: 'POST', data: {}, status: 201 })).value.homework;
  assert.equal(dup.status, 'draft');
  await call('ctrllead', `/api/homework/${dup.id}`, { method: 'DELETE' });
  await call('ctrllead', `/api/homework/${hwId}`, { method: 'DELETE' });
  await call('admin', `/api/tasks/${assign1.taskNumber}`, { status: 404 });
});

test('homework deadlines (allowLate on/off), close/reopen, any-format preset, by_question dispatch, and JSON import/export', { timeout: 90000 }, async (t) => {
  const { dir, call, uploadFile } = await startFixture(t);
  const password = 'homework-extra-password';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '管理员', password }, status: 201 });
  const ids = {};
  for (const [username, name, role] of [
    ['algolead', '算法组长', 'writer'],
    ['stu1', '算法甲', 'reader'],
    ['stu2', '算法乙', 'reader'],
    ['ta1', '算法助教', 'writer'],
  ]) {
    const u = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    ids[username] = u.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  const at = new Date().toISOString();
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('algorithm', '算法组');
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('algorithm', ?, ?)").run(ids.algolead, at);
    for (const u of ['algolead', 'stu1', 'stu2', 'ta1']) {
      db.prepare("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('algorithm', ?, ?)").run(ids[u], at);
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // 1. JSON Import file-based homework with 2 deliverables (one using 'any' preset), past deadline & allowLate=false
  const imported = (await call('algolead', '/api/homework/import', {
    method: 'POST',
    data: {
      title: '算法第2周：模型权重与效果演示提交',
      track: 'algorithm',
      teamId: 'algorithm',
      scope: 'team_only',
      dueAt: '2020-01-01T00:00:00.000Z',
      allowLate: false,
      questions: [
        {
          type: 'file_upload',
          title: 'Python 训练脚本与权重文件',
          prompt: '上传 .py 脚本与任意自定义格式模型权重。',
          points: 60,
          config: { preset: 'any', maxFiles: 10 },
        },
        {
          type: 'file_upload',
          title: '推理效果图片与视频',
          prompt: '上传推理效果图与测试视频。',
          points: 40,
          config: { preset: 'media', maxFiles: 5 },
        },
      ],
    },
    status: 201,
  })).value;
  const hwId = imported.homework.id;
  const [qModel, qDemo] = imported.questions;

  // Export JSON round-trip check
  const exported = (await call('algolead', `/api/homework/${hwId}/export`)).value;
  assert.equal(exported.title, '算法第2周：模型权重与效果演示提交');
  assert.equal(exported.questions.length, 2);
  assert.equal(exported.questions[0].type, 'file_upload');

  // Publish
  await call('algolead', `/api/homework/${hwId}/status`, { method: 'POST', data: { status: 'published', notifyMembers: false } });

  // Student 1 uploads custom .onnx/.pt file (allowed by 'any' preset) + .py file
  const s1SubId = (await call('stu1', `/api/homework/${hwId}/start`, { method: 'POST', data: {} })).value.submission.id;
  await uploadFile('stu1', `/api/homework/submissions/${s1SubId}/files`, { questionId: qModel.id }, 'train.py', 'import math\n');
  await uploadFile('stu1', `/api/homework/submissions/${s1SubId}/files`, { questionId: qModel.id }, 'best.onnx', 'ONNXDATA');
  // Even under 'any' preset, dangerous executables remain blocked
  await uploadFile('stu1', `/api/homework/submissions/${s1SubId}/files`, { questionId: qModel.id }, 'payload.ps1', 'Write-Host 1', 400);

  // Past-due submission rejected when allowLate=false
  await call('stu1', `/api/homework/submissions/${s1SubId}/submit`, { method: 'POST', data: {}, status: 409 });

  // Enable allowLate=true -> submission succeeds and is marked isLate=true
  await call('algolead', `/api/homework/${hwId}`, { method: 'PATCH', data: { allowLate: true } });
  const s1Submitted = (await call('stu1', `/api/homework/submissions/${s1SubId}/submit`, {
    method: 'POST',
    data: { drafts: { [qDemo.id]: { text: '已附推理效果图说明' } } },
  })).value;
  assert.equal(s1Submitted.submission.isLate, true);

  // Student 2 also submits
  const s2SubId = (await call('stu2', `/api/homework/${hwId}/start`, { method: 'POST', data: {} })).value.submission.id;
  await uploadFile('stu2', `/api/homework/submissions/${s2SubId}/files`, { questionId: qDemo.id }, 'result.mp4', 'MP4DATA');
  await call('stu2', `/api/homework/submissions/${s2SubId}/submit`, { method: 'POST', data: {} });

  // Close homework -> stu2 cannot withdraw
  await call('algolead', `/api/homework/${hwId}/status`, { method: 'POST', data: { status: 'closed' } });
  await call('stu2', `/api/homework/submissions/${s2SubId}/withdraw`, { method: 'POST', data: {}, status: 409 });

  // Approve both & dispatch by_question (qDemo) to ta1 -> covers BOTH stu1 and stu2 (2 items)!
  const batch = (await call('algolead', `/api/homework/${hwId}/submissions/approve-batch`, { method: 'POST', data: {} })).value;
  assert.equal(batch.approvedCount, 2);

  const byQAssign = (await call('algolead', `/api/homework/${hwId}/grading-assignments`, {
    method: 'POST',
    data: { assigneeId: ids.ta1, mode: 'by_question', questionIds: [qDemo.id] },
    status: 201,
  })).value.assignment;
  assert.equal(byQAssign.totalCount, 2);
  assert.equal(byQAssign.submissionCount, 2);
  assert.equal(byQAssign.questionCount, 1);

  const taDone = (await call('ta1', `/api/homework/grading-tasks/${byQAssign.id}/grade`, {
    method: 'PUT',
    data: {
      items: [
        { submissionId: s1SubId, questionId: qDemo.id, score: 38, note: '准确' },
        { submissionId: s2SubId, questionId: qDemo.id, score: 35, note: '演示清晰' },
      ],
    },
  })).value;
  assert.equal(taDone.assignment.status, 'completed');

  // Leader scores the remaining deliverable qModel for stu1 -> triggers full graded completion
  await call('algolead', `/api/homework/${hwId}/submissions/${s1SubId}/grade`, {
    method: 'PUT',
    data: { scores: { [qModel.id]: 55 }, notes: { [qModel.id]: '模型完整' }, markGraded: true },
  });

  const finalS1 = (await call('stu1', `/api/homework/submissions/${s1SubId}`)).value;
  assert.equal(finalS1.submission.gradingStatus, 'graded');
  assert.equal(finalS1.submission.totalScore, 93);
});

test('homework custom target members: selective visibility, validation, expected stats, incremental PATCH add, duplicate/export & cross-group admin targeting', { timeout: 90000 }, async (t) => {
  const { dir, call } = await startFixture(t);
  const password = 'homework-targets-password';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '总管理员', password }, status: 201 });
  const ids = {};
  for (const [username, name, role] of [
    ['ctrllead', '电控组长', 'writer'],
    ['alice', '电控小王', 'reader'],
    ['bob', '电控小李', 'reader'],
    ['charlie', '电控小张', 'reader'],
    ['mechmem', '机械组员', 'reader'],
  ]) {
    const u = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    ids[username] = u.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  const at = new Date().toISOString();
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('embedded', '电控组');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('mechanical', '机械组');
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.ctrllead, at);
    for (const u of ['ctrllead', 'alice', 'bob', 'charlie']) {
      db.prepare("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids[u], at);
    }
    db.prepare("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('mechanical', ?, ?)").run(ids.mechmem, at);
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // Publish center exposes only led group's assignableMembers to non-admin leader, and regular members get empty list
  const leadCenter = (await call('ctrllead', '/api/homework/publish-center')).value;
  const leadMemberIds = new Set(leadCenter.assignableMembers.map((m) => m.id));
  assert.ok(leadMemberIds.has(ids.alice) && leadMemberIds.has(ids.bob) && leadMemberIds.has(ids.charlie));
  assert.ok(!leadMemberIds.has(ids.mechmem), 'non-admin group leader must not see other group members');
  const aliceLobbyInit = (await call('alice', '/api/homework')).value;
  assert.equal(aliceLobbyInit.assignableMembers.length, 0);

  // Validation: empty selected list rejected (400), cross-group member rejected (403 for leader)
  await call('ctrllead', '/api/homework', {
    method: 'POST',
    data: { title: '空名单作业', track: 'embedded', teamId: 'embedded', targetMode: 'selected', targetUserIds: [] },
    status: 400,
  });
  await call('ctrllead', '/api/homework', {
    method: 'POST',
    data: { title: '跨组指派越权', track: 'embedded', teamId: 'embedded', targetMode: 'selected', targetUserIds: [ids.mechmem] },
    status: 403,
  });

  // 1. Leader publishes homework strictly targeting [alice, bob] (excluding charlie)
  const created = (await call('ctrllead', '/api/homework', {
    method: 'POST',
    data: {
      title: '电控专项作业（仅小王、小李）',
      track: 'embedded',
      teamId: 'embedded',
      scope: 'team_only',
      targetMode: 'selected',
      targetUserIds: [ids.alice, ids.bob],
      status: 'published',
      notifyMembers: true,
    },
    status: 201,
  })).value.homework;
  assert.equal(created.targetMode, 'selected');
  assert.equal(created.targetCount, 2);
  assert.deepEqual(created.targetUserIds.slice().sort((a, b) => a - b), [ids.alice, ids.bob].sort((a, b) => a - b));
  assert.equal(created.stats.expectedCount, 2);
  assert.equal(created.stats.missingCount, 2);

  // Visibility & submit isolation: alice & bob CAN see/start; charlie & mechmem CANNOT!
  assert.ok((await call('alice', '/api/homework')).value.homeworks.some((h) => h.id === created.id));
  assert.ok((await call('bob', '/api/homework')).value.homeworks.some((h) => h.id === created.id));
  assert.ok(!(await call('charlie', '/api/homework')).value.homeworks.some((h) => h.id === created.id));
  await call('charlie', `/api/homework/${created.id}`, { status: 403 });
  await call('charlie', `/api/homework/${created.id}/start`, { method: 'POST', data: {}, status: 403 });
  await call('mechmem', `/api/homework/${created.id}`, { status: 403 });

  // Alice starts & submits -> missingMembers contains ONLY bob (NOT charlie)
  const aliceSub = (await call('alice', `/api/homework/${created.id}/start`, { method: 'POST', data: {} })).value.submission;
  await call('alice', `/api/homework/submissions/${aliceSub.id}/submit`, { method: 'POST', data: {} });
  const overview1 = (await call('ctrllead', `/api/homework/${created.id}/submissions`)).value;
  assert.deepEqual(overview1.missingMembers.map((m) => m.username), ['bob']);
  assert.equal(overview1.homework.stats.expectedCount, 2);
  assert.equal(overview1.homework.stats.missingCount, 1);

  // Export & Duplicate preserve targetUserIds
  const exported = (await call('ctrllead', `/api/homework/${created.id}/export`)).value;
  assert.equal(exported.targetMode, 'selected');
  assert.equal(exported.targetUserIds.length, 2);
  const dup = (await call('ctrllead', `/api/homework/${created.id}/duplicate`, { method: 'POST', data: {}, status: 201 })).value.homework;
  assert.equal(dup.targetMode, 'selected');
  assert.equal(dup.targetCount, 2);

  // 2. Leader updates published homework to add charlie -> charlie immediately gains access and gets notified (addedNotifyCount=1)
  const patched = (await call('ctrllead', `/api/homework/${created.id}`, {
    method: 'PATCH',
    data: { targetMode: 'selected', targetUserIds: [ids.alice, ids.bob, ids.charlie] },
  })).value;
  assert.equal(patched.addedNotifyCount, 1);
  assert.equal(patched.homework.targetCount, 3);
  assert.equal(patched.homework.stats.expectedCount, 3);
  assert.ok((await call('charlie', '/api/homework')).value.homeworks.some((h) => h.id === created.id));
  await call('charlie', `/api/homework/${created.id}/start`, { method: 'POST', data: {} });

  // 3. Admin creates cross-group custom homework (track='all', scope='all', target=[alice, mechmem])
  const crossHw = (await call('admin', '/api/homework', {
    method: 'POST',
    data: {
      title: '跨组联合调试专项作业',
      track: 'all',
      teamId: '',
      scope: 'all',
      targetMode: 'selected',
      targetUserIds: [ids.alice, ids.mechmem],
      status: 'published',
      notifyMembers: false,
    },
    status: 201,
  })).value.homework;
  assert.equal(crossHw.targetMode, 'selected');
  assert.equal(crossHw.stats.expectedCount, 2);
  assert.ok((await call('alice', '/api/homework')).value.homeworks.some((h) => h.id === crossHw.id));
  assert.ok((await call('mechmem', '/api/homework')).value.homeworks.some((h) => h.id === crossHw.id));
  assert.ok(!(await call('bob', '/api/homework')).value.homeworks.some((h) => h.id === crossHw.id));
  await call('bob', `/api/homework/${crossHw.id}`, { status: 403 });
});

test('homework frontend guards modal flash-close, transform-free native pickers, and safe tab navigation in Edge', async () => {
  const { readdir } = await import('node:fs/promises');
  const { createModalController, cloneData } = await import('../ui/core/modal.js');
  const { state } = await import('../homework/modules/state.js');
  const { runSafeNav } = await import('../homework/modules/workspace-shell.js');
  const { parseHomeworkHash } = await import('../homework/app.js');

  // 1. cloneData deep-clones JSON payloads safely without structuredClone
  const sample = { text: '已提交源码', tags: ['c', { rev: 2 }] };
  const cloned = cloneData(sample, {});
  assert.deepEqual(cloned, sample);
  cloned.tags[1].rev = 99;
  assert.equal(sample.tags[1].rev, 2);
  assert.deepEqual(cloneData(null, { empty: true }), { empty: true });
  assert.deepEqual(cloneData(undefined, {}), {});

  // 2. ui/core/modal.js: default allowBackdropClose = false & 260ms Edge double-click guard
  const makeEmitter = () => {
    const map = new Map();
    return {
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        map.get(type)?.delete(fn);
      },
      emit(type, ev = {}) {
        for (const fn of [...(map.get(type) || [])]) fn(ev);
      },
    };
  };
  let nowMs = 1000;
  const rootEv = makeEmitter();
  const docEv = makeEmitter();
  const closeEv = makeEmitter();
  const dialogBox = { focus() {} };
  const closeBtn = {
    addEventListener: closeEv.addEventListener,
    removeEventListener: closeEv.removeEventListener,
    focus() {},
  };
  const overlay = {
    hidden: true,
    innerHTML: '',
    classList: { add() {}, remove() {} },
    addEventListener: rootEv.addEventListener,
    removeEventListener: rootEv.removeEventListener,
    querySelector(sel) {
      if (sel === '[data-modal-close]') return closeBtn;
      if (sel === '[role="dialog"]') return dialogBox;
      return null;
    },
    querySelectorAll(sel) {
      return sel === '[data-modal-close]' ? [closeBtn] : [];
    },
  };
  const ctrl = createModalController({
    overlayEl: overlay,
    guardMs: 260,
    closeDelayMs: 0,
    boxClass: 'hw-modal-box',
    doc: { activeElement: null, addEventListener: docEv.addEventListener, removeEventListener: docEv.removeEventListener },
    raf: (fn) => fn(),
    now: () => nowMs,
  });

  // Default allowBackdropClose = false refuses backdrop clicks even after > 260ms
  ctrl.open({ title: '作业确认', bodyHtml: '<p>确认</p>' });
  assert.equal(ctrl.isOpen(), true);
  nowMs = 1600;
  rootEv.emit('pointerdown', { target: overlay });
  rootEv.emit('click', { target: overlay, detail: 1 });
  docEv.emit('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(ctrl.isOpen(), true);

  // With allowBackdropClose = true, guard blocks detail === 0, inside-out drag, and <= 260ms pass-through
  nowMs = 2000;
  ctrl.open({ title: '预览弹窗', bodyHtml: '<p>内容</p>', allowBackdropClose: true });
  nowMs = 2260; // delta === 260 (not > 260)
  rootEv.emit('pointerdown', { target: overlay });
  rootEv.emit('click', { target: overlay, detail: 2 });
  assert.equal(ctrl.isOpen(), true);

  nowMs = 2500;
  rootEv.emit('pointerdown', { target: overlay });
  rootEv.emit('click', { target: overlay, detail: 0 });
  assert.equal(ctrl.isOpen(), true);

  rootEv.emit('pointerdown', { target: dialogBox });
  rootEv.emit('click', { target: overlay, detail: 1 });
  assert.equal(ctrl.isOpen(), true);

  // Genuine backdrop click after > 260ms closes cleanly
  nowMs = 2261;
  rootEv.emit('pointerdown', { target: overlay });
  rootEv.emit('click', { target: overlay, detail: 1 });
  assert.equal(ctrl.isOpen(), false);
  ctrl.dispose();

  // 3. homework/modules/workspace-shell.js: runSafeNav catches async errors & restores active tab aria-selected
  const tabAttrs = new Map([['list', 'false'], ['publish', 'true']]);
  const mockTabs = ['list', 'publish'].map((kind) => ({
    dataset: { kind },
    setAttribute(attr, val) {
      if (attr === 'aria-selected') tabAttrs.set(kind, val);
    },
  }));
  const toasts = [];
  state.view = 'list';
  await runSafeNav(
    async () => { throw new Error('网络抖动'); },
    'publish',
    {
      rootEl: { querySelectorAll: (sel) => (sel === '.hw-nav-tab' ? mockTabs : []) },
      onErrorToast: (msg) => toasts.push(msg),
    },
  );
  assert.deepEqual(toasts, ['网络抖动']);
  assert.equal(tabAttrs.get('list'), 'true');
  assert.equal(tabAttrs.get('publish'), 'false');
  assert.deepEqual(parseHomeworkHash('#/grade/ab-12/cd-34'), {
    kind: 'grade',
    params: { homeworkId: 'ab-12', submissionId: 'cd-34' },
  });

  // 4. Source audit across ui/core/modal.js, homework/app.js, and all 7 homework/modules/*.js
  const modalJs = await readFile(new URL('../ui/core/modal.js', import.meta.url), 'utf8');
  assert.equal(/\bstructuredClone\b/.test(modalJs), false, 'ui/core/modal.js must not use structuredClone');

  const moduleEntries = (await readdir(new URL('../homework/modules/', import.meta.url)))
    .filter((f) => f.endsWith('.js'))
    .sort();
  assert.deepEqual(moduleEntries, [
    'state.js',
    'view-approval.js',
    'view-grading.js',
    'view-lobby-work.js',
    'view-publish.js',
    'view-stats.js',
    'workspace-shell.js',
  ]);

  const hwFiles = [
    ['homework/app.js', new URL('../homework/app.js', import.meta.url)],
    ...moduleEntries.map((f) => [`homework/modules/${f}`, new URL(`../homework/modules/${f}`, import.meta.url)]),
  ];
  for (const [label, fileUrl] of hwFiles) {
    const src = await readFile(fileUrl, 'utf8');
    assert.equal(/\bstructuredClone\b/.test(src), false, `${label} must use cloneData without structuredClone`);
    assert.equal(/(?:from|import)\s*\(?['"]\//.test(src), false, `${label} must use relative ES module imports`);
  }

  // 5. CSS GPU & native picker guards on homework/styles.css
  const stylesCss = await readFile(new URL('../homework/styles.css', import.meta.url), 'utf8');
  const strippedCss = stylesCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/backdrop-filter/.test(strippedCss), false, 'homework/styles.css must avoid full-screen backdrop-filter');
  assert.equal(/\.hw-modal-box\s*\{[^}]*scale\(/.test(strippedCss), false, '.hw-modal-box must stay transform-free for Edge native pickers');
});
