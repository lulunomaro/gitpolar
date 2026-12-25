import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

async function startFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-exams-'));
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
  async function call(user, path, { method = 'GET', data, status = 200, raw = false } = {}) {
    const res = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(user && cookies[user] ? { Cookie: cookies[user] } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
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

test('two-stage online exam: written anti-switch, freeze, practical file uploads, C/Python compile & judge, grading and exports', { timeout: 90000 }, async (t) => {
  const { dir, origin, call, uploadFile } = await startFixture(t);
  const password = 'exams-integration-password';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '总管理员', password }, status: 201 });
  const users = [
    ['ctrllead', '电控组长', 'writer'],
    ['mechlead', '机械组长', 'writer'],
    ['alice', '考生小王', 'reader'],
    ['bob', '考生小李', 'reader'],
  ];
  const ids = {};
  for (const [username, name, role] of users) {
    const u = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    ids[username] = u.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  // Seed team leads in SQLite
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('mechanical', '机械组');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('embedded', '电控组');
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.ctrllead, new Date().toISOString());
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('mechanical', ?, ?)").run(ids.mechlead, new Date().toISOString());
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // Verify static exam page & Monaco assets serve with 200
  for (const assetPath of ['/exams/', '/exams/app.js', '/exams/styles.css', '/exams/scaffold.js', '/exams/editor.js', '/exams/editor-worker.js', '/exams/editor.css']) {
    const res = await fetch(origin + assetPath);
    assert.equal(res.status, 200, `asset ${assetPath}`);
    await res.arrayBuffer();
  }

  // Verify runtime capabilities (and ensure internal binary paths / URLs are NOT disclosed)
  const rt = (await call('admin', '/api/exams/runtime')).value;
  assert.equal(rt.runner.languages.c.available, true, 'gcc should be detected');
  assert.equal(rt.runner.languages.python.available, true, 'python should be detected');
  assert.equal(rt.runner.gccBin, undefined);
  assert.equal(rt.runner.pythonBin, undefined);
  assert.equal(rt.runner.sandboxUrl, undefined);

  // Reader cannot create exam; team_only without teamId is rejected
  await call('alice', '/api/exams', { method: 'POST', data: { title: '非法创建' }, status: 403 });
  await call('admin', '/api/exams', { method: 'POST', data: { title: '未绑组', scope: 'team_only', teamId: '' }, status: 400 });

  // Embedded group leader imports a complete two-stage exam (written + practical)
  const imported = (await call('ctrllead', '/api/exams/import', {
    method: 'POST',
    status: 201,
    data: {
      title: '2027 电控与全队综合测试',
      description: '笔试防切屏 + 实机可切屏交代码和 SW 文件',
      track: 'embedded',
      teamId: 'embedded',
      status: 'published',
      writtenDurationMin: 30,
      hasPractical: true,
      practicalDurationMin: 60,
      maxViolations: 1,
      showScoreAfterSubmit: true,
      showAnswerAfterGrade: true,
      questions: [
        {
          section: 'written',
          type: 'single_choice',
          title: 'CAN 标准帧 ID 位宽',
          prompt: '标准 CAN 2.0A 帧 ID 长度是多少位？',
          points: 10,
          config: {
            options: [{ id: 'A', text: '8位' }, { id: 'B', text: '11位' }, { id: 'C', text: '29位' }],
            correctAnswer: 'B',
            explanation: '标准帧 11 位。',
          },
        },
        {
          section: 'written',
          type: 'fill_blank',
          title: '常用波特率',
          prompt: 'STM32 调试串口最常用的默认波特率是 ____。',
          points: 10,
          config: { blanks: [{ label: '空1', answers: ['115200'] }] },
        },
        {
          section: 'written',
          type: 'code',
          title: 'C 语言求和并限幅',
          prompt: '输入整数 a b，输出 a+b（限幅在 [-100, 100]）。',
          points: 30,
          config: {
            allowedLanguages: ['c', 'python'],
            timeLimitMs: 2000,
            testCases: [
              { label: '样例', input: '10 20\n', expectedOutput: '30\n', score: 10, hidden: false },
              { label: '隐藏上限', input: '80 90\n', expectedOutput: '100\n', score: 10, hidden: true },
              { label: '隐藏下限', input: '-70 -60\n', expectedOutput: '-100\n', score: 10, hidden: true },
            ],
          },
        },
        {
          section: 'practical',
          type: 'code',
          title: '实机 Python 脚本：计算滑动平均',
          prompt: '第一行输入整数 n，第二行输入 n 个整数，输出它们的整数平均值（整除）。',
          points: 20,
          config: {
            allowedLanguages: ['python', 'c'],
            timeLimitMs: 2000,
            testCases: [
              { label: '样例', input: '4\n10 20 30 40\n', expectedOutput: '25\n', score: 10, hidden: false },
              { label: '隐藏', input: '3\n5 10 15\n', expectedOutput: '10\n', score: 10, hidden: true },
            ],
          },
        },
        {
          section: 'practical',
          type: 'file_upload',
          title: '实机文件交付（支持 C / Python / SolidWorks 文件）',
          prompt: '请上传本次实机完成的 .c / .py / .sldprt 文件。',
          points: 30,
          config: {
            preset: 'all',
            maxFiles: 5,
            maxFileMb: 20,
            gradingRubric: '结构清晰、可编译或模型完整',
          },
        },
      ],
    },
  })).value;

  const examId = imported.exam.id;
  const qChoice = imported.questions.find((q) => q.type === 'single_choice');
  const qBlank = imported.questions.find((q) => q.type === 'fill_blank');
  const qWrittenCode = imported.questions.find((q) => q.section === 'written' && q.type === 'code');
  const qPracCode = imported.questions.find((q) => q.section === 'practical' && q.type === 'code');
  const qPracFile = imported.questions.find((q) => q.section === 'practical' && q.type === 'file_upload');

  // Mechanical team lead cannot manage embedded team's exam
  await call('mechlead', `/api/exams/${examId}`, { method: 'PATCH', data: { title: '越权修改' }, status: 403 });

  // -------------------------------------------------------------------------
  // Scenario A: Alice triggers screen-switch violation during Written Phase!
  // -------------------------------------------------------------------------
  const aliceStart = (await call('alice', `/api/exams/${examId}/start`, { method: 'POST', data: {}, status: 201 })).value;
  const aliceAttemptId = aliceStart.attempt.id;
  assert.equal(aliceStart.attempt.status, 'written');
  assert.equal(aliceStart.attempt.writtenFrozen, false);
  // Anti-leakage: hidden test cases & correctAnswer must NOT be exposed during exam!
  const aliceChoiceQ = aliceStart.writtenQuestions.find((q) => q.id === qChoice.id);
  assert.equal(aliceChoiceQ.config.correctAnswer, undefined);
  const aliceCodeQ = aliceStart.writtenQuestions.find((q) => q.id === qWrittenCode.id);
  assert.equal(aliceCodeQ.config.publicTestCases.length, 1);
  assert.equal(aliceCodeQ.config.hiddenTestCaseCount, 2);
  // Practical questions must NOT be returned during written phase
  assert.equal(aliceStart.practicalQuestions.length, 0);
  // Uploading practical files during written phase must be rejected (409)
  await uploadFile('alice', `/api/exams/attempts/${aliceAttemptId}/files`, { questionId: qPracFile.id }, 'part.sldprt', 'dummy', 409);

  // Alice switches tab -> violation ends exam immediately, saves & auto-judges written drafts, and hides practical questions!
  const aliceCCode = '#include <stdio.h>\nint main(void){int a,b;if(scanf("%d %d",&a,&b)!=2)return 1;int s=a+b;if(s>100)s=100;if(s<-100)s=-100;printf("%d\\n",s);return 0;}\n';
  const vioRes = (await call('alice', `/api/exams/attempts/${aliceAttemptId}/violation`, {
    method: 'POST',
    data: {
      reason: 'tab_hidden',
      detail: '切换到其他标签页',
      drafts: {
        [qChoice.id]: { selected: 'B' },
        [qWrittenCode.id]: { language: 'c', code: aliceCCode },
      },
    },
  })).value;
  assert.equal(vioRes.terminated, true);
  assert.equal(vioRes.status, 'terminated_violation');
  assert.equal(vioRes.payload.attempt.writtenFrozen, true);
  // Candidate must NEVER see scores even after violation termination
  assert.equal(vioRes.payload.attempt.autoScore, null, 'candidate violation payload must hide autoScore');
  assert.equal(vioRes.payload.attempt.manualScore, null, 'candidate violation payload must hide manualScore');
  assert.equal(vioRes.payload.attempt.totalScore, null, 'candidate violation payload must hide totalScore');
  assert.equal(vioRes.payload.practicalQuestions.length, 0, 'written-terminated candidate must never see practical questions');

  // Manager detail confirms violation still auto-judged saved written code (10 choice + 30 C code = 40)
  const aliceMgrDetail = (await call('ctrllead', `/api/exams/${examId}/attempts/${aliceAttemptId}/detail`)).value;
  assert.equal(aliceMgrDetail.attempt.autoScore, 40, 'violation should still auto-judge saved written code on backend');

  // Alice cannot edit answers or enter practical after violation termination
  await call('alice', `/api/exams/attempts/${aliceAttemptId}/answers/${qBlank.id}`, {
    method: 'PUT',
    data: { answer: { blanks: ['115200'] } },
    status: 409,
  });
  await call('alice', `/api/exams/attempts/${aliceAttemptId}/finish-written`, { method: 'POST', data: {}, status: 409 });

  // Leader resets Alice's attempt so she could retake, while preserving audit history
  await call('ctrllead', `/api/exams/${examId}/attempts/${aliceAttemptId}/reset`, { method: 'POST', data: {} });
  const historyList = (await call('ctrllead', `/api/exams/${examId}/attempts?history=1`)).value;
  assert.equal(historyList.attempts.length, 1);
  assert.equal(historyList.attempts[0].isActive, false);
  // Writes to reset/inactive attempt must be rejected
  await call('alice', `/api/exams/attempts/${aliceAttemptId}/heartbeat`, { method: 'POST', data: {}, status: 409 });

  // -------------------------------------------------------------------------
  // Scenario B: Bob completes Written (incl. C compile/run/judge) -> Freezes
  // Written -> Enters Practical (switch allowed!) -> Runs Python -> Uploads
  // .c / .py / .sldprt -> Final Submit -> Leader Grades & Exports CSV/ZIP
  // -------------------------------------------------------------------------
  const bobStart = (await call('bob', `/api/exams/${examId}/start`, { method: 'POST', data: {}, status: 201 })).value;
  const bobAttemptId = bobStart.attempt.id;

  await call('bob', `/api/exams/attempts/${bobAttemptId}/answers/${qChoice.id}`, {
    method: 'PUT',
    data: { answer: { selected: 'B' } },
  });
  await call('bob', `/api/exams/attempts/${bobAttemptId}/answers/${qBlank.id}`, {
    method: 'PUT',
    data: { answer: { blanks: ['115200'] } },
  });

  // Security check: C #include path traversal rejected cleanly
  const badC = (await call('bob', `/api/exams/attempts/${bobAttemptId}/code/run`, {
    method: 'POST',
    data: { questionId: qWrittenCode.id, language: 'c', code: '#include "/etc/passwd"\nint main(){return 0;}', stdin: '' },
  })).value.result;
  assert.equal(badC.status, 'INVALID');

  // Compile & run valid C code with custom stdin
  const cSolution = [
    '#include <stdio.h>',
    'int main(void) {',
    '  int a, b;',
    '  if (scanf("%d %d", &a, &b) != 2) return 1;',
    '  int s = a + b;',
    '  if (s > 100) s = 100;',
    '  if (s < -100) s = -100;',
    '  printf("%d\\n", s);',
    '  return 0;',
    '}',
  ].join('\n');
  const cRun = (await call('bob', `/api/exams/attempts/${bobAttemptId}/code/run`, {
    method: 'POST',
    data: { questionId: qWrittenCode.id, language: 'c', code: cSolution, stdin: '75 50\n' },
  })).value.result;
  assert.equal(cRun.status, 'OK');
  assert.equal(cRun.stdout.trim(), '100');

  // Judge C code against all 3 cases (1 public + 2 hidden)
  const cJudge = (await call('bob', `/api/exams/attempts/${bobAttemptId}/code/judge`, {
    method: 'POST',
    data: { questionId: qWrittenCode.id, language: 'c', code: cSolution },
  })).value;
  assert.equal(cJudge.result.status, 'AC');
  assert.equal(cJudge.result.passedCount, 3);
  assert.equal(cJudge.autoScore, null, 'candidate code judge response must hide numeric autoScore');
  assert.equal(cJudge.result.cases.every((c) => c.score === undefined), true, 'candidate code judge cases must hide per-case scores');
  // Hidden cases must NOT reveal input/expectedOutput to candidate!
  const hiddenCase = cJudge.result.cases.find((c) => c.hidden);
  assert.ok(hiddenCase);
  assert.equal(hiddenCase.input, undefined);
  assert.equal(hiddenCase.expectedOutput, undefined);

  // Two-stage exam must reject calling /submit directly during written phase
  await call('bob', `/api/exams/attempts/${bobAttemptId}/submit`, { method: 'POST', data: {}, status: 409 });

  // Grading an in-progress attempt must be rejected (409)
  await call('ctrllead', `/api/exams/${examId}/attempts/${bobAttemptId}/grade`, {
    method: 'PUT',
    data: { scores: { [qPracFile.id]: 10 } },
    status: 409,
  });

  // Clearing code invalidates stale autoScore; restoring valid code re-scores on finish-written!
  await call('bob', `/api/exams/attempts/${bobAttemptId}/answers/${qWrittenCode.id}`, {
    method: 'PUT',
    data: { answer: { language: 'c', code: '' } },
  });
  const afterClear = (await call('bob', `/api/exams/attempts/${bobAttemptId}`)).value;
  assert.equal(afterClear.answers[qWrittenCode.id].autoScore, null, 'candidate attempt payload must hide per-question autoScore');
  const afterClearMgr = (await call('ctrllead', `/api/exams/${examId}/attempts/${bobAttemptId}/detail`)).value;
  assert.equal(afterClearMgr.answers[qWrittenCode.id].autoScore, 0);
  await call('bob', `/api/exams/attempts/${bobAttemptId}/answers/${qWrittenCode.id}`, {
    method: 'PUT',
    data: { answer: { language: 'c', code: cSolution } },
  });

  // Finish written -> freezes written & enters practical (NOT submitted yet!)
  const pracStage = (await call('bob', `/api/exams/attempts/${bobAttemptId}/finish-written`, {
    method: 'POST',
    data: {},
  })).value;
  assert.equal(pracStage.attempt.status, 'practical');
  assert.equal(pracStage.attempt.writtenFrozen, true);
  assert.equal(pracStage.practicalQuestions.length, 2);

  // Attempting to edit frozen written answer must fail with 409!
  await call('bob', `/api/exams/attempts/${bobAttemptId}/answers/${qChoice.id}`, {
    method: 'PUT',
    data: { answer: { selected: 'A' } },
    status: 409,
  });
  await call('bob', `/api/exams/attempts/${bobAttemptId}/code/run`, {
    method: 'POST',
    data: { questionId: qWrittenCode.id, language: 'c', code: cSolution, stdin: '' },
    status: 409,
  });

  // Switching windows in Practical phase must be ignored (never penalizes!)
  const pracSwitch = (await call('bob', `/api/exams/attempts/${bobAttemptId}/violation`, {
    method: 'POST',
    data: { reason: 'window_blur' },
  })).value;
  assert.equal(pracSwitch.ignored, true);
  assert.equal(pracSwitch.terminated, false);
  assert.equal(pracSwitch.status, 'practical');

  // Practical Python coding question (auto-judged on final submit even if only saved/run!)
  const pySolution = 'n = int(input())\narr = list(map(int, input().split()))\nprint(sum(arr) // n)\n';
  const pyRun = (await call('bob', `/api/exams/attempts/${bobAttemptId}/code/run`, {
    method: 'POST',
    data: { questionId: qPracCode.id, language: 'python', code: pySolution, stdin: '2\n10 20\n' },
  })).value.result;
  assert.equal(pyRun.status, 'OK');
  assert.equal(pyRun.stdout.trim(), '15');

  // Practical file uploads: .c, .py, .sldprt allowed; .exe blocked!
  await uploadFile('bob', `/api/exams/attempts/${bobAttemptId}/files`, { questionId: qPracFile.id }, 'malware.exe', 'MZ...', 400);
  const f1 = (await uploadFile('bob', `/api/exams/attempts/${bobAttemptId}/files`, { questionId: qPracFile.id }, 'motor_ctrl.c', '/* c driver */')).value.file;
  const f2 = (await uploadFile('bob', `/api/exams/attempts/${bobAttemptId}/files`, { questionId: qPracFile.id }, 'vision.py', 'print("ok")\n')).value.file;
  const f3 = (await uploadFile('bob', `/api/exams/attempts/${bobAttemptId}/files`, { questionId: qPracFile.id }, 'chassis_base.sldprt', 'SOLIDWORKS-PART-BINARY')).value.file;

  // Verify downloaded bytes match exact upload and attachment header is set
  const dl = await call('bob', `/api/exams/files/${f3.id}`, { raw: true });
  assert.equal(dl.buffer.toString('utf8'), 'SOLIDWORKS-PART-BINARY');
  assert.match(dl.headers.get('content-disposition'), /attachment/i);

  // Alice cannot download Bob's file!
  await call('alice', `/api/exams/files/${f3.id}`, { status: 403 });

  // Delete & re-upload test
  await call('bob', `/api/exams/attempts/${bobAttemptId}/files/${f2.id}`, { method: 'DELETE' });
  await uploadFile('bob', `/api/exams/attempts/${bobAttemptId}/files`, { questionId: qPracFile.id }, 'vision_v2.py', 'print("v2")\n');

  // Final submit! (Should auto-judge Bob's practical Python code automatically!)
  const submitted = (await call('bob', `/api/exams/attempts/${bobAttemptId}/submit`, {
    method: 'POST',
    data: { drafts: { [qPracFile.id]: { note: '已完成电机控制与底盘建模' } } },
  })).value;
  assert.equal(submitted.attempt.status, 'submitted');
  // Candidate submit response must hide numeric scores
  assert.equal(submitted.attempt.autoScore, null);
  assert.equal(submitted.attempt.manualScore, null);
  assert.equal(submitted.attempt.totalScore, null);
  assert.equal(submitted.attempt.gradingStatus, 'pending'); // still has manual file_upload question

  // Cannot upload files after final submit
  await uploadFile('bob', `/api/exams/attempts/${bobAttemptId}/files`, { questionId: qPracFile.id }, 'late.c', 'late', 409);

  // Manager views detail: backend Auto score = 10 (choice) + 10 (blank) + 30 (C code) + 20 (Python practical auto-judged!) = 70
  // Grading BEFORE leader approval must be rejected (409 — strict separation!)
  const detail = (await call('ctrllead', `/api/exams/${examId}/attempts/${bobAttemptId}/detail`)).value;
  assert.equal(detail.attempt.autoScore, 70);
  assert.equal(detail.attempt.totalScore, 70);
  assert.equal(detail.files.length, 3);
  assert.ok(detail.events.length >= 4);

  await call('ctrllead', `/api/exams/${examId}/attempts/${bobAttemptId}/grade`, {
    method: 'PUT',
    status: 409,
    data: { scores: { [qPracFile.id]: 28 }, markGraded: true },
  });

  // Approve first, then grade practical file upload (28/30), mark graded
  await call('ctrllead', `/api/exams/${examId}/attempts/${bobAttemptId}/approve`, {
    method: 'POST',
    data: { decision: 'approved', note: '核验正常通过' },
  });

  const graded = (await call('ctrllead', `/api/exams/${examId}/attempts/${bobAttemptId}/grade`, {
    method: 'PUT',
    data: {
      scores: { [qPracFile.id]: 28 },
      notes: { [qPracFile.id]: '代码规范，SW 模型完整' },
      graderComment: '=SUM(A1:A2) 整体表现优秀',
      markGraded: true,
    },
  })).value;
  assert.equal(graded.attempt.autoScore, 70);
  assert.equal(graded.attempt.manualScore, 28);
  assert.equal(graded.attempt.totalScore, 98);
  assert.equal(graded.attempt.gradingStatus, 'graded');

  // Even after graded + showAnswerAfterGrade=true, candidate view must NEVER leak scores, rankings, grader comments, or hidden test cases!
  const bobPostGrade = (await call('bob', `/api/exams/attempts/${bobAttemptId}`)).value;
  assert.equal(bobPostGrade.attempt.autoScore, null);
  assert.equal(bobPostGrade.attempt.manualScore, null);
  assert.equal(bobPostGrade.attempt.totalScore, null);
  assert.equal(bobPostGrade.attempt.graderComment, '');
  assert.equal(bobPostGrade.attempt.gradedBy, null);
  assert.equal(bobPostGrade.attempt.graderName, '');
  assert.equal(bobPostGrade.exam.showScoreAfterSubmit, false);
  assert.equal(bobPostGrade.exam.myAttempt.autoScore, null);
  assert.equal(bobPostGrade.exam.myAttempt.manualScore, null);
  assert.equal(bobPostGrade.exam.myAttempt.totalScore, null);
  assert.equal(bobPostGrade.answers[qWrittenCode.id].autoScore, null);
  assert.equal(bobPostGrade.answers[qPracFile.id].manualScore, null);
  assert.equal(bobPostGrade.answers[qPracFile.id].graderNote, '');
  const bobPostCodeQ = bobPostGrade.writtenQuestions.find((q) => q.id === qWrittenCode.id);
  assert.equal(bobPostCodeQ.config.testCases, undefined);
  assert.equal(bobPostCodeQ.config.publicTestCases.every((c) => c.score === undefined), true);
  const bobPostHiddenCase = bobPostGrade.answers[qWrittenCode.id].codeResult.cases.find((c) => c.hidden);
  assert.equal(bobPostHiddenCase.input, undefined);
  assert.equal(bobPostHiddenCase.expectedOutput, undefined);
  assert.equal(bobPostHiddenCase.score, undefined);

  // Passing ?manage=1 as candidate must NOT bypass score hiding, and lobby/detail/scores endpoints stay locked
  const bobManageAttempt = (await call('bob', `/api/exams/attempts/${bobAttemptId}?manage=1`)).value;
  assert.equal(bobManageAttempt.attempt.totalScore, null);
  assert.equal(bobManageAttempt.attempt.graderComment, '');
  const bobLobby = (await call('bob', '/api/exams')).value;
  const bobLobbyExam = bobLobby.exams.find((e) => e.id === examId);
  assert.ok(bobLobbyExam && bobLobbyExam.myAttempt);
  assert.equal(bobLobbyExam.myAttempt.autoScore, null);
  assert.equal(bobLobbyExam.myAttempt.manualScore, null);
  assert.equal(bobLobbyExam.myAttempt.totalScore, null);
  await call('bob', '/api/exams/scores-center', { status: 403 });
  await call('bob', `/api/exams/${examId}/attempts`, { status: 403 });
  await call('bob', `/api/exams/${examId}/grades.csv`, { status: 403 });

  // Export CSV (verifying formula injection neutralization) & ZIP
  const csvRes = await call('ctrllead', `/api/exams/${examId}/grades.csv`, { raw: true });
  const csvText = csvRes.buffer.toString('utf8');
  assert.ok(csvText.includes('考生小李'));
  assert.ok(csvText.includes('98'));
  assert.ok(csvText.includes("'=SUM(A1:A2)"), 'CSV formula prefix should be neutralized');

  const zipRes = await call('ctrllead', `/api/exams/${examId}/submissions.zip`, { raw: true });
  assert.equal(zipRes.buffer.subarray(0, 4).toString('hex'), '504b0304', 'valid ZIP header');
  const singleZipRes = await call('ctrllead', `/api/exams/${examId}/attempts/${bobAttemptId}/files.zip`, { raw: true });
  assert.equal(singleZipRes.buffer.subarray(0, 4).toString('hex'), '504b0304', 'valid single-attempt ZIP header');

  // Ensure f1 download works for manager too
  const mgrDl = await call('ctrllead', `/api/exams/files/${f1.id}`, { raw: true });
  assert.equal(mgrDl.buffer.toString('utf8'), '/* c driver */');
});

test('leader post-exam approval, flexible grading dispatch (by_question / by_attempt / mixed), tasks & notifications integration', { timeout: 90000 }, async (t) => {
  const { dir, call, uploadFile } = await startFixture(t);
  const password = 'exams-grading-password';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '总管理员', password }, status: 201 });
  const users = [
    ['ctrllead', '电控组长', 'writer'],
    ['mechlead2', '机械组长乙', 'writer'],
    ['pmuser', '项管非组长', 'writer'],
    ['grader1', '电控老队员甲', 'reader'],
    ['grader2', '电控老队员乙', 'writer'],
    ['selfcand', '电控参试队员丁', 'reader'],
    ['outsider', '机械组员丙', 'reader'],
    ['cand1', '考生张三', 'reader'],
    ['cand2', '考生李四', 'reader'],
  ];
  const ids = {};
  for (const [username, name, role] of users) {
    const u = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    ids[username] = u.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  // Seed team structure (including a non-leader PM to verify PM cannot enter approval/grading)
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    const ts = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('mechanical', '机械组');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('embedded', '电控组');
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.ctrllead, ts);
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('mechanical', ?, ?)").run(ids.mechlead2, ts);
    db.prepare("INSERT OR REPLACE INTO org_project_managers(user_id, created_at) VALUES(?, ?)").run(ids.pmuser, ts);
    db.prepare("INSERT OR REPLACE INTO org_team_members(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.grader1, ts);
    db.prepare("INSERT OR REPLACE INTO org_team_members(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.grader2, ts);
    db.prepare("INSERT OR REPLACE INTO org_team_members(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.selfcand, ts);
    db.prepare("INSERT OR REPLACE INTO org_team_members(team_id, user_id, created_at) VALUES('mechanical', ?, ?)").run(ids.outsider, ts);
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // 1. Verify track label renamed to '全部'
  const runtime = (await call('admin', '/api/exams/runtime')).value;
  assert.equal(runtime.tracks[0].id, 'all');
  assert.equal(runtime.tracks[0].label, '全部');

  // 2. Import exam with 1 auto + 3 manual questions
  const imported = (await call('ctrllead', '/api/exams/import', {
    method: 'POST',
    status: 201,
    data: {
      title: '2027 电控审批与分发阅卷考核',
      track: 'embedded',
      teamId: 'embedded',
      status: 'published',
      writtenDurationMin: 30,
      hasPractical: true,
      practicalDurationMin: 40,
      questions: [
        { section: 'written', type: 'single_choice', title: '客观单选', points: 10, config: { options: [{ id: 'A', text: '1' }, { id: 'B', text: '2' }], correctAnswer: 'A' } },
        { section: 'written', type: 'short_answer', title: '简答题一：PID 原理', points: 20, config: { referenceAnswer: '比例积分微分控制', gradingRubric: '答出三项作用得满分' } },
        { section: 'written', type: 'short_answer', title: '简答题二：CAN 仲裁', points: 20, config: { referenceAnswer: '低 ID 优先显性电平仲裁' } },
        { section: 'practical', type: 'file_upload', title: '实机题：代码工程提交', points: 30, config: { preset: 'embedded' } },
      ],
    },
  })).value;
  const examId = imported.exam.id;
  const [qAuto, qShort1, qShort2, qFile3] = imported.questions;

  // Attach reference asset to qFile3
  const refAsset = (await uploadFile('ctrllead', `/api/exams/${examId}/questions/${qFile3.id}/assets`, {}, 'spec.pdf', '%PDF-1.4-REF')).value.asset;

  // 2b. STRICT permission isolation BEFORE leader dispatches grading tasks:
  // ONLY admins and group leaders may enter approval/grading; non-leaders (including PM & regular members) are completely blocked!
  const g1PreLobby = (await call('grader1', '/api/exams')).value;
  assert.equal(g1PreLobby.permissions.canAccessAuthor, false);
  assert.equal(g1PreLobby.permissions.canAccessApproval, false);
  assert.equal(g1PreLobby.permissions.canAccessGrading, false);
  assert.equal(g1PreLobby.permissions.canAccessScores, false);
  assert.equal(g1PreLobby.permissions.canAccessReview, false);
  assert.equal(g1PreLobby.permissions.canManageAny, false);
  assert.equal(g1PreLobby.exams[0].canManage, false);
  assert.equal(g1PreLobby.exams[0].stats, undefined);
  await call('grader1', '/api/exams/author-center', { status: 403 });
  await call('grader1', '/api/exams/approval-center', { status: 403 });
  await call('grader1', '/api/exams/grading-center', { status: 403 });
  await call('grader1', '/api/exams/scores-center', { status: 403 });
  await call('grader1', '/api/exams/review-center', { status: 403 });
  await call('grader1', `/api/exams/${examId}?manage=1`, { status: 403 });
  await call('grader1', `/api/exams/${examId}`, { method: 'DELETE', status: 403 });
  await call('grader1', `/api/exams/${examId}/attempts`, { status: 403 });
  await call('grader1', `/api/exams/${examId}/grading-assignments`, { status: 403 });
  await call('grader1', `/api/exams/${examId}/grades.csv`, { status: 403 });

  const pmPreLobby = (await call('pmuser', '/api/exams')).value;
  assert.equal(pmPreLobby.permissions.canAccessAuthor, false);
  assert.equal(pmPreLobby.permissions.canAccessApproval, false);
  assert.equal(pmPreLobby.permissions.canAccessGrading, false);
  assert.equal(pmPreLobby.permissions.canAccessScores, false);
  assert.equal(pmPreLobby.permissions.canAccessReview, false);
  assert.equal(pmPreLobby.permissions.canCreate, false);
  await call('pmuser', '/api/exams/author-center', { status: 403 });
  await call('pmuser', '/api/exams/approval-center', { status: 403 });
  await call('pmuser', '/api/exams/grading-center', { status: 403 });
  await call('pmuser', '/api/exams/scores-center', { status: 403 });
  await call('pmuser', '/api/exams/review-center', { status: 403 });
  await call('pmuser', `/api/exams/${examId}?manage=1`, { status: 403 });
  await call('pmuser', `/api/exams/${examId}`, { method: 'DELETE', status: 403 });
  await call('pmuser', `/api/exams/${examId}/attempts`, { status: 403 });

  // Mechanical team leader can enter author/approval/grading/scores center for own team, but CANNOT see, edit, or delete embedded exam/paper!
  const mechAuthorCenter = (await call('mechlead2', '/api/exams/author-center')).value;
  assert.ok(Array.isArray(mechAuthorCenter.papers));
  assert.equal(mechAuthorCenter.papers.some((p) => p.id === examId), false);
  const mechApprovalCenter = (await call('mechlead2', '/api/exams/approval-center')).value;
  assert.equal(mechApprovalCenter.managedExams.some((e) => e.id === examId), false);
  const mechScoresCenter = (await call('mechlead2', '/api/exams/scores-center')).value;
  assert.equal(mechScoresCenter.managedExams.some((e) => e.id === examId), false);
  const mechCenter = (await call('mechlead2', '/api/exams/grading-center')).value;
  assert.equal(mechCenter.roleMode, 'manager');
  assert.equal(mechCenter.managedExams.some((e) => e.id === examId), false);
  await call('mechlead2', `/api/exams/${examId}?manage=1`, { status: 403 });
  await call('mechlead2', `/api/exams/${examId}`, { method: 'DELETE', status: 403 });
  await call('mechlead2', `/api/exams/${examId}/attempts`, { status: 403 });

  // Unbound (team_id='', track='all') exam is strictly full-site-admin only, even if created_by is a demoted admin now leading a group!
  const unboundExam = (await call('admin', '/api/exams', {
    method: 'POST',
    status: 201,
    data: { title: '全队无归属总考', track: 'all', teamId: '', status: 'published' },
  })).value.exam;
  const dbDemote = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    dbDemote.prepare('UPDATE exams SET created_by=? WHERE id=?').run(ids.ctrllead, unboundExam.id);
  } finally {
    dbDemote.close();
  }
  await call('ctrllead', `/api/exams/${unboundExam.id}?manage=1`, { status: 403 });
  await call('ctrllead', `/api/exams/${unboundExam.id}`, { method: 'DELETE', status: 403 });
  await call('ctrllead', `/api/exams/${unboundExam.id}/attempts`, { status: 403 });
  await call('ctrllead', `/api/exams/${unboundExam.id}/grades.csv`, { status: 403 });
  const ctrlAuthorCheck = (await call('ctrllead', '/api/exams/author-center')).value;
  assert.ok(Array.isArray(ctrlAuthorCheck.papers));
  assert.equal(ctrlAuthorCheck.papers.some((p) => p.id === unboundExam.id), false);
  const ctrlApprovalCheck = (await call('ctrllead', '/api/exams/approval-center')).value;
  assert.equal(ctrlApprovalCheck.managedExams.some((e) => e.id === unboundExam.id), false);
  const ctrlCenterCheck = (await call('ctrllead', '/api/exams/grading-center')).value;
  assert.equal(ctrlCenterCheck.managedExams.some((e) => e.id === unboundExam.id), false);
  const ctrlScoresCheck = (await call('ctrllead', '/api/exams/scores-center')).value;
  assert.equal(ctrlScoresCheck.managedExams.some((e) => e.id === unboundExam.id), false);
  const adminApprovalUnbound = (await call('admin', '/api/exams/approval-center')).value;
  assert.equal(adminApprovalUnbound.managedExams.some((e) => e.id === unboundExam.id), true);
  const adminScoresUnbound = (await call('admin', '/api/exams/scores-center')).value;
  assert.equal(adminScoresUnbound.managedExams.some((e) => e.id === unboundExam.id), true);
  // Also verify unbound paper (team_id='', track='all') is strictly full-site-admin only!
  const unboundPaper = (await call('admin', '/api/exams/papers', {
    method: 'POST',
    status: 201,
    data: { title: '全队无归属母卷', track: 'all', teamId: '' },
  })).value.paper;
  const dbDemotePaper = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    dbDemotePaper.prepare('UPDATE exam_papers SET created_by=? WHERE id=?').run(ids.ctrllead, unboundPaper.id);
  } finally {
    dbDemotePaper.close();
  }
  await call('ctrllead', `/api/exams/papers/${unboundPaper.id}`, { status: 403 });
  await call('ctrllead', `/api/exams/papers/${unboundPaper.id}`, { method: 'DELETE', status: 403 });
  assert.equal((await call('ctrllead', '/api/exams/author-center')).value.papers.some((p) => p.id === unboundPaper.id), false);
  assert.equal((await call('admin', '/api/exams/author-center')).value.papers.some((p) => p.id === unboundPaper.id), true);
  await call('admin', `/api/exams/papers/${unboundPaper.id}`, { method: 'DELETE' });
  // Clean up unbound exam so it doesn't clutter subsequent assertions
  await call('admin', `/api/exams/${unboundExam.id}`, { method: 'DELETE' });
  await call('admin', `/api/exams/${unboundExam.id}`, { status: 404 });

  // Admin & Embedded leader CAN access author-center, approval-center, grading-center, and scores-center and see embedded exam
  const adminAuthor = (await call('admin', '/api/exams/author-center')).value;
  assert.ok(Array.isArray(adminAuthor.papers));
  assert.ok(Array.isArray(adminAuthor.tracks) && adminAuthor.tracks.length > 0);
  const ctrlAuthor = (await call('ctrllead', '/api/exams/author-center')).value;
  assert.ok(Array.isArray(ctrlAuthor.papers));
  const adminScores = (await call('admin', '/api/exams/scores-center')).value;
  assert.equal(adminScores.managedExams.some((e) => e.id === examId), true);
  const ctrlScores = (await call('ctrllead', '/api/exams/scores-center')).value;
  assert.equal(ctrlScores.managedExams.some((e) => e.id === examId), true);
  const adminApproval = (await call('admin', '/api/exams/approval-center')).value;
  assert.equal(adminApproval.managedExams.some((e) => e.id === examId), true);
  const adminCenter = (await call('admin', '/api/exams/grading-center')).value;
  assert.equal(adminCenter.roleMode, 'manager');
  assert.equal(adminCenter.managedExams.some((e) => e.id === examId), true);
  const ctrlApproval = (await call('ctrllead', '/api/exams/approval-center')).value;
  assert.equal(ctrlApproval.managedExams.some((e) => e.id === examId), true);
  const ctrlCenter = (await call('ctrllead', '/api/exams/grading-center')).value;
  assert.equal(ctrlCenter.roleMode, 'manager');
  assert.equal(ctrlCenter.managedExams.some((e) => e.id === examId), true);
  const ctrlManage = (await call('ctrllead', `/api/exams/${examId}?manage=1`)).value;
  assert.equal(ctrlManage.exam.canManage, true);
  assert.equal(ctrlManage.questions.length, 4);

  // 3. Both cand1 and cand2 complete written + practical + upload files + submit
  const finishCandidate = async (userKey, fileName, fileBody) => {
    const started = (await call(userKey, `/api/exams/${examId}/start`, { method: 'POST', data: {}, status: 201 })).value;
    const aid = started.attempt.id;
    await call(userKey, `/api/exams/attempts/${aid}/finish-written`, {
      method: 'POST',
      data: {
        drafts: {
          [qAuto.id]: { selected: 'A' },
          [qShort1.id]: { text: `${userKey} 的 PID 回答` },
          [qShort2.id]: { text: `${userKey} 的 CAN 回答` },
        },
      },
    });
    const uploaded = (await uploadFile(userKey, `/api/exams/attempts/${aid}/files`, { questionId: qFile3.id }, fileName, fileBody)).value.file;
    const done = (await call(userKey, `/api/exams/attempts/${aid}/submit`, {
      method: 'POST',
      data: { drafts: { [qFile3.id]: { note: `${userKey} 实机说明` } } },
    })).value;
    assert.equal(done.attempt.status, 'submitted');
    assert.equal(done.attempt.reviewStatus, 'pending_approval');
    return { attemptId: aid, fileId: uploaded.id };
  };

  const c1 = await finishCandidate('cand1', 'cand1_main.c', '/* cand1 */');
  const c2 = await finishCandidate('cand2', 'cand2_main.c', '/* cand2 */');

  // Leader receives pending-approval notification pointing to dedicated approval tab
  const leadNotifs1 = (await call('ctrllead', '/api/notifications/list?category=task')).value.items;
  assert.ok(
    leadNotifs1.some((n) => n.eventType === 'exam_pending_approval' && n.linkUrl.includes(`/exams/#/approval/${examId}`)),
    'leader should receive pending approval notification linking to #/approval/:examId',
  );

  // 4. Dispatching BEFORE approval must fail (409)
  await call('ctrllead', `/api/exams/${examId}/grading-assignments`, {
    method: 'POST',
    status: 409,
    data: { assigneeId: ids.grader1, mode: 'by_question', questionIds: [qShort1.id] },
  });
  await call('ctrllead', `/api/exams/${examId}/grading-assignments`, {
    method: 'POST',
    status: 409,
    data: { assigneeId: ids.grader1, mode: 'by_attempt', attemptIds: [c1.attemptId] },
  });

  // 5. Leader rejects cand1 first, then approves cand1, and batch-approves remaining cand2
  const rejRes = (await call('ctrllead', `/api/exams/${examId}/attempts/${c1.attemptId}/approve`, {
    method: 'POST',
    data: { decision: 'rejected', note: '先核查一下文件' },
  })).value;
  assert.equal(rejRes.attempt.reviewStatus, 'rejected');

  await call('ctrllead', `/api/exams/${examId}/attempts/${c1.attemptId}/approve`, {
    method: 'POST',
    data: { decision: 'approved', note: '核验正常通过' },
  });
  const batchRes = (await call('ctrllead', `/api/exams/${examId}/attempts/approve-batch`, {
    method: 'POST',
    data: { note: '批量审批通过' },
  })).value;
  assert.equal(batchRes.approvedCount, 1);
  assert.deepEqual(batchRes.approvedIds, [c2.attemptId]);

  // 6. Cross-team dispatch by non-admin leader must be rejected (403)
  await call('ctrllead', `/api/exams/${examId}/grading-assignments`, {
    method: 'POST',
    status: 403,
    data: { assigneeId: ids.outsider, mode: 'by_question', questionIds: [qShort1.id] },
  });

  // 7. Dispatch Mode 1 (by_question): grader1 grades qShort1 across ALL approved attempts (cand1 + cand2)
  const assign1 = (await call('ctrllead', `/api/exams/${examId}/grading-assignments`, {
    method: 'POST',
    status: 201,
    data: {
      assigneeId: ids.grader1,
      mode: 'by_question',
      questionIds: [qShort1.id],
      priority: 'high',
      note: '统一批改简答题一',
    },
  })).value.assignment;
  assert.equal(assign1.mode, 'by_question');
  assert.equal(assign1.totalCount, 2);
  assert.equal(assign1.attemptCount, 2);
  assert.equal(assign1.questionCount, 1);
  assert.ok(assign1.taskNumber >= 1);

  // 8. Overlapping dispatch on already-assigned (cand2, qShort1) must fail with 409!
  await call('ctrllead', `/api/exams/${examId}/grading-assignments`, {
    method: 'POST',
    status: 409,
    data: {
      assigneeId: ids.grader2,
      mode: 'by_attempt',
      attemptIds: [c2.attemptId],
    },
  });

  // Dispatch Mode 2 (by_attempt) for cand2's remaining unassigned manual questions (qShort2, qFile3)
  const assign2 = (await call('ctrllead', `/api/exams/${examId}/grading-assignments`, {
    method: 'POST',
    status: 201,
    data: {
      assigneeId: ids.grader2,
      mode: 'by_attempt',
      attemptIds: [c2.attemptId],
      questionIds: [qShort2.id, qFile3.id],
    },
  })).value.assignment;
  assert.equal(assign2.mode, 'by_attempt');
  assert.equal(assign2.totalCount, 2);
  assert.equal(assign2.attemptCount, 1);
  assert.equal(assign2.questionCount, 2);

  // 9. Dispatch Mode 3 (mixed with exact pairs): grader1 grades cand1's qShort2 and qFile3 ONLY
  const assign3 = (await call('ctrllead', `/api/exams/${examId}/grading-assignments`, {
    method: 'POST',
    status: 201,
    data: {
      assigneeId: ids.grader1,
      mode: 'mixed',
      pairs: [
        { attemptId: c1.attemptId, questionId: qShort2.id },
        { attemptId: c1.attemptId, questionId: qFile3.id },
      ],
    },
  })).value.assignment;
  assert.equal(assign3.mode, 'mixed');
  assert.equal(assign3.totalCount, 2);
  assert.equal(assign3.attemptCount, 1);
  assert.equal(assign3.questionCount, 2);

  // 10. Anti-peek & self-grading guards:
  // (a) Assigned grader1 cannot start taking the same exam (403)
  await call('grader1', `/api/exams/${examId}/start`, { method: 'POST', data: {}, status: 403 });
  // (b) Member who took exam cannot be assigned to grade their own attempt (400)
  const selfAtt = await finishCandidate('selfcand', 'self.c', '/* self */');
  await call('ctrllead', `/api/exams/${examId}/attempts/${selfAtt.attemptId}/approve`, {
    method: 'POST',
    data: { decision: 'approved' },
  });
  await call('ctrllead', `/api/exams/${examId}/grading-assignments`, {
    method: 'POST',
    status: 400,
    data: { assigneeId: ids.selfcand, mode: 'by_attempt', attemptIds: [selfAtt.attemptId] },
  });

  // 11. Verify tasks & notifications integration + task center protections for grader1
  const g1Tasks = (await call('grader1', '/api/tasks?dimension=personal')).value.tasks;
  const linkedTask1 = g1Tasks.find((tk) => tk.number === assign1.taskNumber);
  const linkedTask3 = g1Tasks.find((tk) => tk.number === assign3.taskNumber);
  assert.ok(linkedTask1, 'by_question assignment should appear in grader1 /api/tasks');
  assert.ok(linkedTask3, 'mixed assignment should appear in grader1 /api/tasks');
  assert.equal(linkedTask1.externalSource, 'exam_grading');
  assert.equal(linkedTask1.externalUrl, `/exams/#/grading-task/${assign1.id}`);
  assert.equal(linkedTask1.sourceLabel, '在线考试阅卷');
  assert.equal(linkedTask1.status, 'open');
  assert.equal(linkedTask1.canCompleteWhole, false);
  assert.equal(linkedTask1.canDelete, false);
  assert.ok(!linkedTask1.description.includes('考生张三'), 'native task description must not leak candidate names');
  // Grader cannot manually mark complete or delete exam_grading task via /api/tasks (409)
  await call('grader1', `/api/tasks/${assign1.taskNumber}`, {
    method: 'POST',
    status: 409,
    data: { action: 'complete', done: true },
  });
  // Unassigned teammate (grader2) cannot read grader1's grading task via /api/tasks (403)
  await call('grader2', `/api/tasks/${assign1.taskNumber}`, { status: 403 });

  const g1Notifs = (await call('grader1', '/api/notifications/list?category=task')).value.items;
  assert.ok(
    g1Notifs.some((n) => n.eventType === 'exam_grading_assigned' && n.linkUrl === `/exams/#/grading-task/${assign1.id}`),
    'grader1 should receive exam_grading_assigned notification',
  );

  const g1Lobby = (await call('grader1', '/api/exams')).value;
  assert.equal(g1Lobby.myGradingTasks.length, 2);
  assert.equal(g1Lobby.permissions.canAccessAuthor, false, 'dispatched regular grader MUST NOT gain author tab access');
  assert.equal(g1Lobby.permissions.canAccessApproval, false, 'dispatched regular grader MUST NOT gain approval tab access');
  assert.equal(g1Lobby.permissions.canAccessScores, false, 'dispatched regular grader MUST NOT gain scores tab access');
  assert.equal(g1Lobby.permissions.canAccessGrading, true);
  assert.equal(g1Lobby.permissions.canAccessReview, true);
  assert.equal(g1Lobby.permissions.canManageAny, false);
  // After dispatch, grader1 STILL gets 403 on author-center, approval-center, & scores-center, and opens grading-center ONLY in 'grader' mode!
  await call('grader1', '/api/exams/author-center', { status: 403 });
  await call('grader1', '/api/exams/approval-center', { status: 403 });
  await call('grader1', '/api/exams/scores-center', { status: 403 });
  const g1GradingCenter = (await call('grader1', '/api/exams/grading-center')).value;
  assert.deepEqual(Object.keys(g1GradingCenter).sort(), ['managedExams', 'myGradingTasks', 'roleMode']);
  assert.equal(g1GradingCenter.roleMode, 'grader');
  assert.deepEqual(g1GradingCenter.managedExams, []);
  assert.equal(g1GradingCenter.myGradingTasks.length, 2);
  // Grader1 STILL cannot access leader approval, management builder, or attempts list
  await call('grader1', `/api/exams/${examId}?manage=1`, { status: 403 });
  await call('grader1', `/api/exams/${examId}/attempts`, { status: 403 });
  await call('grader1', `/api/exams/${examId}/attempts/approve-batch`, { method: 'POST', data: {}, status: 403 });

  // 12. Strict least-privilege isolation check on Assignment 3
  const ws3 = (await call('grader1', `/api/exams/grading-tasks/${assign3.id}`)).value;
  assert.equal(ws3.attempts.length, 1);
  assert.equal(ws3.attempts[0].id, c1.attemptId);
  assert.deepEqual(ws3.questions.map((q) => q.id).sort(), [qShort2.id, qFile3.id].sort());
  // Can download assigned candidate's file & question reference asset
  const dlAssigned = await call('grader1', `/api/exams/files/${c1.fileId}`, { raw: true });
  assert.equal(dlAssigned.buffer.toString('utf8'), '/* cand1 */');
  const dlRef = await call('grader1', `/api/exams/${examId}/assets/${refAsset.id}`, { raw: true });
  assert.equal(dlRef.buffer.toString('utf8'), '%PDF-1.4-REF');
  // CANNOT download unassigned candidate's file (cand2_main.c)
  await call('grader1', `/api/exams/files/${c2.fileId}`, { status: 403 });
  // CANNOT tamper with unassigned pair on assign3
  await call('grader1', `/api/exams/grading-tasks/${assign3.id}/grade`, {
    method: 'PUT',
    status: 403,
    data: { items: [{ attemptId: c2.attemptId, questionId: qShort2.id, manualScore: 10 }] },
  });
  // Outsider cannot access grader1's grading workspace
  await call('outsider', `/api/exams/grading-tasks/${assign3.id}`, { status: 403 });

  // 13. Grader1 completes Assignment 1 -> auto-completes linked Task #1 & notifies leader!
  const outOfRange = await call('grader1', `/api/exams/grading-tasks/${assign1.id}/grade`, {
    method: 'PUT',
    status: 400,
    data: { items: [{ attemptId: c1.attemptId, questionId: qShort1.id, manualScore: 25 }] },
  });
  assert.ok(outOfRange.value.error);

  const doneWs1 = (await call('grader1', `/api/exams/grading-tasks/${assign1.id}/grade`, {
    method: 'PUT',
    data: {
      items: [
        { attemptId: c1.attemptId, questionId: qShort1.id, manualScore: 18, graderNote: 'PID 原理清晰' },
        { attemptId: c2.attemptId, questionId: qShort1.id, manualScore: 15, graderNote: '缺少微分说明' },
      ],
    },
  })).value;
  assert.equal(doneWs1.assignment.status, 'completed');
  assert.equal(doneWs1.assignment.completedCount, 2);

  // Linked task in /api/tasks must be automatically completed!
  const task1After = (await call('grader1', `/api/tasks/${assign1.taskNumber}`)).value.task;
  assert.equal(task1After.status, 'completed');

  // Leader receives completion notification
  const leadNotifs2 = (await call('ctrllead', '/api/notifications/list?category=task')).value.items;
  assert.ok(
    leadNotifs2.some((n) => n.eventType === 'exam_grading_completed' && n.meta?.assignmentId === assign1.id),
    'leader should receive exam_grading_completed notification',
  );

  // Complete Assignment 3 -> cand1 now has all 3 manual questions scored -> attempt auto-becomes 'graded'!
  const doneWs3 = (await call('grader1', `/api/exams/grading-tasks/${assign3.id}/grade`, {
    method: 'PUT',
    data: {
      items: [
        { attemptId: c1.attemptId, questionId: qShort2.id, manualScore: 17, graderNote: 'CAN 仲裁准确' },
        { attemptId: c1.attemptId, questionId: qFile3.id, manualScore: 26, graderNote: '代码结构清楚' },
      ],
    },
  })).value;
  assert.equal(doneWs3.assignment.status, 'completed');

  const c1Detail = (await call('ctrllead', `/api/exams/${examId}/attempts/${c1.attemptId}/detail`)).value;
  assert.equal(c1Detail.attempt.autoScore, 10);
  assert.equal(c1Detail.attempt.manualScore, 61);
  assert.equal(c1Detail.attempt.totalScore, 71);
  assert.equal(c1Detail.attempt.gradingStatus, 'graded');

  // Rejecting cand1 after completed assignment immediately revokes grader1's file download access (403)
  await call('ctrllead', `/api/exams/${examId}/attempts/${c1.attemptId}/approve`, {
    method: 'POST',
    data: { decision: 'rejected', note: '复核驳回' },
  });
  await call('grader1', `/api/exams/files/${c1.fileId}`, { status: 403 });
  // Manager direct-grade on rejected attempt must fail with 409!
  await call('ctrllead', `/api/exams/${examId}/attempts/${c1.attemptId}/grade`, {
    method: 'PUT',
    status: 409,
    data: { scores: { [qShort1.id]: 10 } },
  });
  // Re-approve cand1 and verify deleting qShort1 recomputes totalScore cleanly (71 - 18 = 53!)
  await call('ctrllead', `/api/exams/${examId}/attempts/${c1.attemptId}/approve`, {
    method: 'POST',
    data: { decision: 'approved' },
  });
  await call('ctrllead', `/api/exams/${examId}/questions/${qShort1.id}`, { method: 'DELETE' });
  const c1AfterDelQ = (await call('ctrllead', `/api/exams/${examId}/attempts/${c1.attemptId}/detail`)).value;
  assert.equal(c1AfterDelQ.attempt.totalScore, 53);

  // 14. Cancel Assignment 2 -> deletes linked task, notifies grader2, returns 410 on workspace, AND revokes grader2 grading-center access!
  await call('ctrllead', `/api/exams/${examId}/grading-assignments/${assign2.id}`, { method: 'DELETE' });
  await call('grader2', `/api/tasks/${assign2.taskNumber}`, { status: 404 });
  await call('grader2', `/api/exams/grading-tasks/${assign2.id}`, { status: 410 });
  const g2AfterCancelLobby = (await call('grader2', '/api/exams')).value;
  assert.equal(g2AfterCancelLobby.permissions.canAccessApproval, false);
  assert.equal(g2AfterCancelLobby.permissions.canAccessGrading, false);
  assert.equal(g2AfterCancelLobby.permissions.canAccessReview, false);
  await call('grader2', '/api/exams/approval-center', { status: 403 });
  await call('grader2', '/api/exams/grading-center', { status: 403 });
  await call('grader2', '/api/exams/review-center', { status: 403 });
  const g2Notifs = (await call('grader2', '/api/notifications/list?category=task')).value.items;
  assert.ok(g2Notifs.some((n) => n.eventType === 'exam_grading_cancelled'));
});

test('author-locked code scaffold, compile-only endpoint (C & Python), and server-side anti-tamper enforcement', { timeout: 90000 }, async (t) => {
  const {
    parseScaffold,
    validateAgainstScaffold,
    extractDisplayAndRanges,
    isScaffoldCodeAnswered,
  } = await import('../backend/exam-scaffold.mjs');

  const pidTemplate = [
    '#include <stdio.h>',
    'double Kp = 0.5, Ki = 0.1, Kd = 0.05;',
    'double previousError = 0.0, integral = 0.0;',
    'double pidControl(double setpoint, double currentSpeed) {',
    '    double error = /*[[*//*]]*/;',
    '    integral += /*[[*//*]]*/;',
    '    double derivative = /*[[*//*]]*/;',
    '    double output = /*[[*//*]]*/;',
    '    previousError = /*[[*//*]]*/;',
    '    return /*[[*//*]]*/;',
    '}',
    'int main(void) {',
    '    double sp, cur;',
    '    if (scanf("%lf %lf", &sp, &cur) != 2) return 0;',
    '    for (int i = 0; i < 3; i++) {',
    '        cur += pidControl(sp, cur);',
    '        printf("%.2f\\n", cur);',
    '    }',
    '    return 0;',
    '}',
  ].join('\n');

  const parsedPid = parseScaffold(pidTemplate);
  assert.equal(parsedPid.hasLocks, true);
  assert.equal(parsedPid.slotCount, 6);
  assert.equal(parsedPid.initialCode.includes('/*[[*/'), false);
  assert.equal(isScaffoldCodeAnswered(pidTemplate, parsedPid.initialCode), false, 'untouched locked scaffold should not count as answered');

  const filledPid = [
    '#include <stdio.h>',
    'double Kp = 0.5, Ki = 0.1, Kd = 0.05;',
    'double previousError = 0.0, integral = 0.0;',
    'double pidControl(double setpoint, double currentSpeed) {',
    '    double error = setpoint - currentSpeed;',
    '    integral += error;',
    '    double derivative = error - previousError;',
    '    double output = Kp * error + Ki * integral + Kd * derivative;',
    '    previousError = error;',
    '    return output;',
    '}',
    'int main(void) {',
    '    double sp, cur;',
    '    if (scanf("%lf %lf", &sp, &cur) != 2) return 0;',
    '    for (int i = 0; i < 3; i++) {',
    '        cur += pidControl(sp, cur);',
    '        printf("%.2f\\n", cur);',
    '    }',
    '    return 0;',
    '}',
  ].join('\n');

  const validCheck = validateAgainstScaffold(pidTemplate, filledPid);
  assert.equal(validCheck.valid, true);
  assert.equal(validCheck.slots.length, 6);
  assert.equal(validCheck.slots[0], 'setpoint - currentSpeed');
  assert.equal(isScaffoldCodeAnswered(pidTemplate, filledPid), true);

  // Reject modifying frozen Kp constant
  const tamperedKp = filledPid.replace('Kp = 0.5', 'Kp = 9.9');
  assert.equal(validateAgainstScaffold(pidTemplate, tamperedKp).valid, false);
  // Reject newline inside single-line inline slot
  const inlineNewline = filledPid.replace('setpoint - currentSpeed', 'setpoint\n - currentSpeed');
  assert.equal(validateAgainstScaffold(pidTemplate, inlineNewline).valid, false);

  // Block editable region for Python
  const pyBlockTemplate = [
    'def solve(a, b):',
    '    # === EDIT START ===',
    '    # === EDIT END ===',
    'x, y = map(int, input().split())',
    'print(solve(x, y))',
  ].join('\n');
  const parsedPy = parseScaffold(pyBlockTemplate);
  assert.equal(parsedPy.hasLocks, true);
  assert.equal(parsedPy.slotCount, 1);
  assert.equal(parsedPy.slots[0].multiline, true);
  const filledPy = [
    'def solve(a, b):',
    '    # === EDIT START ===',
    '    s = a + b',
    '    return s',
    '    # === EDIT END ===',
    'x, y = map(int, input().split())',
    'print(solve(x, y))',
  ].join('\n');
  assert.equal(validateAgainstScaffold(pyBlockTemplate, filledPy).valid, true);
  assert.equal(validateAgainstScaffold(pyBlockTemplate, filledPy.replace('print(solve(x, y))', 'print(999)')).valid, false);
  assert.equal(extractDisplayAndRanges(pyBlockTemplate, 'legacy code', { allowLegacyFallback: true }).matchedScaffold, false);
  // Undefined savedCode loads non-locked starterCode; explicit empty string stays empty; frozen blank stays blank
  assert.equal(extractDisplayAndRanges('int main(){return 0;}', undefined).text, 'int main(){return 0;}');
  assert.equal(extractDisplayAndRanges('int main(){return 0;}', '').text, '');
  assert.equal(extractDisplayAndRanges(pidTemplate, '', { allowLegacyFallback: true }).text, '');
  // Untouched locked scaffold with compilable default is still unanswered
  const defaultAnsTemplate = 'print(/*[[*/15/*]]*/)\n';
  assert.equal(isScaffoldCodeAnswered(defaultAnsTemplate, parseScaffold(defaultAnsTemplate).initialCode), false);
  // Adjacent empty slots untouched is unanswered
  assert.equal(isScaffoldCodeAnswered('a/*[[*//*]]*//*[[*//*]]*/b', 'ab'), false);
  // Oversized code rejected immediately before backtracking
  assert.equal(validateAgainstScaffold(pidTemplate, 'a'.repeat(130 * 1024)).valid, false);

  // End-to-end API checks
  const { call } = await startFixture(t);
  const password = 'scaffold-test-password';
  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '管理员', password }, status: 201 });
  await call('admin', '/api/users', { method: 'POST', data: { username: 'stu1', name: '考生甲', role: 'reader', password }, status: 201 });
  await call('stu1', '/api/login', { method: 'POST', data: { username: 'stu1', password } });

  const imported = (await call('admin', '/api/exams/import', {
    method: 'POST',
    status: 201,
    data: {
      title: '锁定框架与编译测试',
      track: 'embedded',
      status: 'published',
      writtenDurationMin: 30,
      hasPractical: false,
      questions: [
        {
          section: 'written',
          type: 'code',
          title: '空白编程题（默认无预填代码）',
          prompt: '自由编写',
          points: 10,
          config: { allowedLanguages: ['c', 'python'], testCases: [] },
        },
        {
          section: 'written',
          type: 'code',
          title: 'PID 锁定框架补全',
          prompt: '补全 PID 控制函数中的 6 处空隙',
          points: 30,
          config: {
            allowedLanguages: ['c'],
            starterCode: { c: pidTemplate },
            testCases: [
              { label: '样例', input: '100 0\n', expectedOutput: '65.00\n92.75\n109.21\n', score: 30, hidden: false },
            ],
          },
        },
        {
          section: 'written',
          type: 'code',
          title: 'Python 多行区域锁定框架',
          prompt: '实现 solve(a, b)',
          points: 20,
          config: {
            allowedLanguages: ['python'],
            starterCode: { python: pyBlockTemplate },
            testCases: [
              { label: '样例', input: '7 8\n', expectedOutput: '15\n', score: 20, hidden: false },
            ],
          },
        },
      ],
    },
  })).value;

  const [qBlankCode, qPid, qPyBlock] = imported.questions;
  assert.equal(qBlankCode.config.starterCode.c, '', 'new code question without starterCode should default to empty');
  assert.equal(qBlankCode.config.starterCode.python, '', 'new python code question without starterCode should default to empty');

  const started = (await call('stu1', `/api/exams/${imported.exam.id}/start`, { method: 'POST', data: {}, status: 201 })).value;
  const aid = started.attempt.id;

  // 1. Server rejects tampered locked scaffold on answers, compile, run, judge
  await call('stu1', `/api/exams/attempts/${aid}/answers/${qPid.id}`, {
    method: 'PUT',
    status: 400,
    data: { answer: { language: 'c', code: tamperedKp } },
  });
  await call('stu1', `/api/exams/attempts/${aid}/code/compile`, {
    method: 'POST',
    status: 400,
    data: { questionId: qPid.id, language: 'c', code: tamperedKp },
  });
  await call('stu1', `/api/exams/attempts/${aid}/code/run`, {
    method: 'POST',
    status: 400,
    data: { questionId: qPid.id, language: 'c', code: tamperedKp, stdin: '100 0\n' },
  });
  await call('stu1', `/api/exams/attempts/${aid}/code/judge`, {
    method: 'POST',
    status: 400,
    data: { questionId: qPid.id, language: 'c', code: tamperedKp },
  });

  // 2. Compile-only endpoint: C syntax error -> CE; C valid -> OK
  const badCompileC = (await call('stu1', `/api/exams/attempts/${aid}/code/compile`, {
    method: 'POST',
    data: { questionId: qPid.id, language: 'c', code: parsedPid.initialCode },
  })).value.result;
  assert.equal(badCompileC.mode, 'compile');
  assert.equal(badCompileC.status, 'CE');
  assert.equal(badCompileC.compiled, false);

  const okCompileC = (await call('stu1', `/api/exams/attempts/${aid}/code/compile`, {
    method: 'POST',
    data: { questionId: qPid.id, language: 'c', code: filledPid },
  })).value.result;
  assert.equal(okCompileC.mode, 'compile');
  assert.equal(okCompileC.status, 'OK');
  assert.equal(okCompileC.compiled, true);

  // 3. Run & Judge valid filled PID scaffold -> AC (30 pts)
  const runPid = (await call('stu1', `/api/exams/attempts/${aid}/code/run`, {
    method: 'POST',
    data: { questionId: qPid.id, language: 'c', code: filledPid, stdin: '100 0\n' },
  })).value.result;
  assert.equal(runPid.status, 'OK');
  assert.equal(runPid.stdout.replace(/\r\n/g, '\n').trim(), '65.00\n92.75\n109.21');

  const judgePid = (await call('stu1', `/api/exams/attempts/${aid}/code/judge`, {
    method: 'POST',
    data: { questionId: qPid.id, language: 'c', code: filledPid },
  })).value;
  assert.equal(judgePid.result.status, 'AC');
  assert.equal(judgePid.autoScore, null, 'candidate code judge must hide numeric autoScore');

  // 4. Compile-only Python: syntax error -> CE; valid syntax with runtime zero-div -> OK (does NOT execute!)
  const badSyntaxPy = [
    'def solve(a, b):',
    '    # === EDIT START ===',
    '    return (a + b',
    '    # === EDIT END ===',
    'x, y = map(int, input().split())',
    'print(solve(x, y))',
  ].join('\n');
  const pyCe = (await call('stu1', `/api/exams/attempts/${aid}/code/compile`, {
    method: 'POST',
    data: { questionId: qPyBlock.id, language: 'python', code: badSyntaxPy },
  })).value.result;
  assert.equal(pyCe.status, 'CE');
  assert.equal(pyCe.compiled, false);

  const pyRuntimeZeroDiv = [
    'def solve(a, b):',
    '    # === EDIT START ===',
    '    return 1 / 0',
    '    # === EDIT END ===',
    'x, y = map(int, input().split())',
    'print(solve(x, y))',
  ].join('\n');
  const pyCompileOnlyOk = (await call('stu1', `/api/exams/attempts/${aid}/code/compile`, {
    method: 'POST',
    data: { questionId: qPyBlock.id, language: 'python', code: pyRuntimeZeroDiv },
  })).value.result;
  assert.equal(pyCompileOnlyOk.status, 'OK', 'python compile-only checks syntax without executing');
  assert.equal(pyCompileOnlyOk.compiled, true);

  // UTF-8 BOM Python file must pass compile-only check identically to python3 runtime
  const pyBomOk = (await call('stu1', `/api/exams/attempts/${aid}/code/compile`, {
    method: 'POST',
    data: { questionId: qBlankCode.id, language: 'python', code: '\uFEFFprint(123)\n' },
  })).value.result;
  assert.equal(pyBomOk.status, 'OK');
  assert.equal(pyBomOk.compiled, true);

  // Save valid Python block solution, then try sending tampered PID draft on submit -> must preserve valid 30+20=50 score!
  await call('stu1', `/api/exams/attempts/${aid}/answers/${qPyBlock.id}`, {
    method: 'PUT',
    data: { answer: { language: 'python', code: filledPy } },
  });
  const submitted = (await call('stu1', `/api/exams/attempts/${aid}/submit`, {
    method: 'POST',
    data: { drafts: { [qPid.id]: { language: 'c', code: tamperedKp } } },
  })).value;
  assert.equal(submitted.attempt.status, 'submitted');
  assert.equal(submitted.attempt.autoScore, null, 'candidate submit response must hide autoScore');
  assert.equal(submitted.attempt.totalScore, null, 'candidate submit response must hide totalScore');

  const adminPidDetail = (await call('admin', `/api/exams/${imported.exam.id}/attempts/${aid}/detail`)).value;
  assert.equal(adminPidDetail.answers[qPid.id].autoScore, 30, 'PID question backend score must be 30');
  assert.equal(adminPidDetail.attempt.autoScore, 50, 'tampered draft on submit must be ignored, keeping valid 30 + 20 score');
});

test('decoupled paper library (编写试题) vs published exam sessions (考试发布): independent lifecycle, snapshot isolation & permissions', { timeout: 90000 }, async (t) => {
  const { dir, call, uploadFile } = await startFixture(t);
  const password = 'paper-decouple-password';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '总管理员', password }, status: 201 });
  const users = [
    ['ctrllead', '电控组长', 'writer'],
    ['mechlead', '机械组长', 'writer'],
    ['stu', '考生小明', 'reader'],
  ];
  const ids = {};
  for (const [username, name, role] of users) {
    const u = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    ids[username] = u.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('mechanical', '机械组');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('embedded', '电控组');
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.ctrllead, new Date().toISOString());
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('mechanical', ?, ?)").run(ids.mechlead, new Date().toISOString());
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // 1. Regular user strictly forbidden from Paper Library endpoints
  await call('stu', '/api/exams/author-center', { status: 403 });
  await call('stu', '/api/exams/papers', { status: 403 });
  await call('stu', '/api/exams/papers', { method: 'POST', data: { title: '越权建卷' }, status: 403 });

  // 2. Import a paper into the Paper Library — must NOT create a published exam in Lobby!
  const imported = (await call('ctrllead', '/api/exams/papers/import', {
    method: 'POST',
    status: 201,
    data: {
      title: '电控招新母卷',
      track: 'embedded',
      teamId: 'embedded',
      scope: 'all',
      writtenDurationMin: 45,
      hasPractical: true,
      practicalDurationMin: 60,
      questions: [
        {
          section: 'written',
          type: 'single_choice',
          title: 'CAN 标准帧位宽',
          points: 40,
          config: { options: ['8位', '11位'], correctAnswer: 'B' },
        },
        {
          section: 'practical',
          type: 'file_upload',
          title: '电机工程交付',
          points: 60,
          config: { preset: 'embedded' },
        },
      ],
    },
  })).value;
  const paperId = imported.paper.id;
  const qChoiceId = imported.questions.find((q) => q.section === 'written').id;
  const qFileId = imported.questions.find((q) => q.section === 'practical').id;

  const lobbyBeforePublish = (await call('ctrllead', '/api/exams')).value;
  assert.equal(lobbyBeforePublish.exams.length, 0, 'importing a paper into Paper Library must NOT publish an exam');

  // 3. Cross-team leader cannot inspect, modify, publish, or delete ctrllead's paper
  await call('mechlead', `/api/exams/papers/${paperId}`, { status: 403 });
  await call('mechlead', `/api/exams/papers/${paperId}`, { method: 'PATCH', data: { title: '偷改' }, status: 403 });
  await call('mechlead', `/api/exams/papers/${paperId}/publish`, { method: 'POST', data: {}, status: 403 });
  await call('mechlead', `/api/exams/papers/${paperId}`, { method: 'DELETE', status: 403 });

  // 4. Upload a reference asset on the paper question
  const paperAsset = (await uploadFile(
    'ctrllead',
    `/api/exams/papers/${paperId}/questions/${qFileId}/assets`,
    {},
    'motor_guide.txt',
    'original-paper-asset-v1',
  )).value.asset;
  const dlPaperAsset = await call('ctrllead', paperAsset.url, { raw: true });
  assert.equal(dlPaperAsset.buffer.toString('utf8'), 'original-paper-asset-v1');

  // 5. Publish two independent exam sessions from the same paper (first saves updated paper meta too)
  const pub1 = (await call('ctrllead', `/api/exams/papers/${paperId}/publish`, {
    method: 'POST',
    status: 201,
    data: {
      savePaperFirst: true,
      paperMeta: {
        title: '电控招新母卷（精校版）',
        track: 'embedded',
        teamId: 'embedded',
        scope: 'all',
        writtenDurationMin: 50,
        hasPractical: true,
        practicalDurationMin: 60,
        maxViolations: 1,
      },
      examTitle: '2026 电控一轮考核',
    },
  })).value;
  assert.equal(pub1.exam.title, '2026 电控一轮考核');
  assert.equal(pub1.exam.status, 'published');
  assert.equal(pub1.exam.paperId, paperId);
  assert.equal(pub1.exam.hasSourcePaper, true);
  assert.equal(pub1.exam.writtenDurationMin, 50);
  assert.equal(pub1.paper.title, '电控招新母卷（精校版）');
  assert.equal(pub1.paper.publishedCount, 1);

  const pub2 = (await call('ctrllead', `/api/exams/papers/${paperId}/publish`, {
    method: 'POST',
    status: 201,
    data: { title: '2026 电控补考' },
  })).value;
  assert.equal(pub2.exam.title, '2026 电控补考');
  assert.equal(pub2.paper.publishedCount, 2);

  const exam1Detail = (await call('ctrllead', `/api/exams/${pub1.exam.id}?manage=1`)).value;
  const exam1Asset = exam1Detail.questions.find((q) => q.section === 'practical').assets[0];
  assert.ok(exam1Asset, 'published exam 1 must have its own cloned reference asset');
  assert.notEqual(exam1Asset.id, paperAsset.id);

  // 6. Mutating the paper (updating question, adding question, deleting paper asset) MUST NOT alter published exams!
  await call('ctrllead', `/api/exams/papers/${paperId}/questions/${qChoiceId}`, {
    method: 'PATCH',
    data: { title: '已修改的母卷题目', points: 25 },
  });
  await call('ctrllead', `/api/exams/papers/${paperId}/questions`, {
    method: 'POST',
    status: 201,
    data: { section: 'written', type: 'true_false', title: '新增母卷判断题', points: 15, config: { correctAnswer: true } },
  });
  await call('ctrllead', `/api/exams/papers/${paperId}/questions/${qFileId}/assets/${paperAsset.id}`, { method: 'DELETE' });

  const exam1AfterPaperEdit = (await call('ctrllead', `/api/exams/${pub1.exam.id}?manage=1`)).value;
  assert.equal(exam1AfterPaperEdit.questions.length, 2, 'editing paper must NOT add/remove questions on published exam');
  assert.equal(exam1AfterPaperEdit.questions.find((q) => q.section === 'written').title, 'CAN 标准帧位宽');
  const exam1AssetDl = await call('ctrllead', exam1Asset.url, { raw: true });
  assert.equal(exam1AssetDl.buffer.toString('utf8'), 'original-paper-asset-v1', 'deleting paper asset must NOT delete published exam asset');

  // 7. Deleting Exam #1 in 考试发布 MUST NOT delete or modify the Paper in 编写试题!
  await call('ctrllead', `/api/exams/${pub1.exam.id}`, { method: 'DELETE' });
  const authorAfterExamDelete = (await call('ctrllead', '/api/exams/author-center')).value;
  assert.equal(authorAfterExamDelete.papers.length, 1, 'deleting published exam MUST preserve source paper in author-center');
  assert.equal(authorAfterExamDelete.papers[0].id, paperId);
  assert.equal(authorAfterExamDelete.papers[0].publishedCount, 1, 'remaining published count should be 1 (Exam #2)');
  const paperAfterExamDelete = (await call('ctrllead', `/api/exams/papers/${paperId}`)).value;
  assert.equal(paperAfterExamDelete.questions.length, 3, 'all 3 paper questions MUST remain intact after deleting published exam');

  // 8. Deleting the Paper in 编写试题 MUST NOT delete or break Published Exam #2!
  await call('ctrllead', `/api/exams/papers/${paperId}`, { method: 'DELETE' });
  const authorAfterPaperDelete = (await call('ctrllead', '/api/exams/author-center')).value;
  assert.equal(authorAfterPaperDelete.papers.length, 0);

  const lobbyAfterPaperDelete = (await call('ctrllead', '/api/exams')).value;
  assert.equal(lobbyAfterPaperDelete.exams.length, 1);
  assert.equal(lobbyAfterPaperDelete.exams[0].id, pub2.exam.id);
  assert.equal(lobbyAfterPaperDelete.exams[0].hasSourcePaper, false);
  // Candidate can still take Exam #2 and download its reference asset!
  const stuStart = (await call('stu', `/api/exams/${pub2.exam.id}/start`, { method: 'POST', data: {}, status: 201 })).value;
  assert.equal(stuStart.writtenQuestions.length, 1);
  const exam2Detail = (await call('ctrllead', `/api/exams/${pub2.exam.id}?manage=1`)).value;
  const exam2Asset = exam2Detail.questions.find((q) => q.section === 'practical').assets[0];
  const exam2AssetDl = await call('ctrllead', exam2Asset.url, { raw: true });
  assert.equal(exam2AssetDl.buffer.toString('utf8'), 'original-paper-asset-v1');

  // 9. Saving Published Exam #2 back into the Paper Library restores an independent paper + assets
  const savedBack = (await call('ctrllead', `/api/exams/${pub2.exam.id}/save-as-paper`, {
    method: 'POST',
    status: 201,
    data: {},
  })).value.paper;
  assert.equal(savedBack.title, '2026 电控补考');
  assert.equal(savedBack.writtenCount, 1);
  assert.equal(savedBack.practicalCount, 1);
  const savedBackDetail = (await call('ctrllead', `/api/exams/papers/${savedBack.id}`)).value;
  const savedBackAsset = savedBackDetail.questions.find((q) => q.section === 'practical').assets[0];
  assert.ok(savedBackAsset);
  const savedBackAssetDl = await call('ctrllead', savedBackAsset.url, { raw: true });
  assert.equal(savedBackAssetDl.buffer.toString('utf8'), 'original-paper-asset-v1');

  // 10. Publishing a practical-only paper with hasPractical=false must fail with 400 (prevents 0-question exams)
  const practicalOnlyPaper = (await call('ctrllead', '/api/exams/papers/import', {
    method: 'POST',
    status: 201,
    data: {
      title: '纯实机测试卷',
      track: 'embedded',
      teamId: 'embedded',
      hasPractical: true,
      questions: [
        { section: 'practical', type: 'file_upload', title: '仅实机题', points: 100, config: { preset: 'embedded' } },
      ],
    },
  })).value.paper;
  await call('ctrllead', `/api/exams/papers/${practicalOnlyPaper.id}/publish`, {
    method: 'POST',
    status: 400,
    data: { hasPractical: false },
  });
});

test('scores-center group metadata & strict candidate score/ranking privacy (incl. legacy flag & cross-team leader)', { timeout: 90000 }, async (t) => {
  const { dir, call } = await startFixture(t);
  const password = 'scores-privacy-password';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '总管理员', password }, status: 201 });
  const users = [
    ['ctrllead', '电控组长', 'writer'],
    ['mechlead', '机械组长', 'writer'],
    ['cand', '普通参考人', 'reader'],
  ];
  const ids = {};
  for (const [username, name, role] of users) {
    const u = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    ids[username] = u.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('embedded', '电控组');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('mechanical', '机械组');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('algorithm', '算法组');
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.ctrllead, new Date().toISOString());
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('mechanical', ?, ?)").run(ids.mechlead, new Date().toISOString());
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // Create exams across 3 groups: embedded, mechanical, algorithm
  const embExam = (await call('ctrllead', '/api/exams/import', {
    method: 'POST',
    status: 201,
    data: {
      title: '电控分组测验',
      track: 'embedded',
      teamId: 'embedded',
      scope: 'all',
      status: 'published',
      hasPractical: false,
      showScoreAfterSubmit: true,
      questions: [
        { section: 'written', type: 'single_choice', title: '嵌入式题1', points: 60, config: { options: ['A', 'B'], correctAnswer: 'A' } },
        { section: 'written', type: 'short_answer', title: '嵌入式主观题', points: 40, config: { referenceAnswer: 'PID' } },
      ],
    },
  })).value;
  const mechExam = (await call('mechlead', '/api/exams/import', {
    method: 'POST',
    status: 201,
    data: {
      title: '机械分组测验',
      track: 'mechanical',
      teamId: 'mechanical',
      scope: 'all',
      status: 'published',
      hasPractical: false,
      questions: [
        { section: 'written', type: 'single_choice', title: '机械题1', points: 100, config: { options: ['A', 'B'], correctAnswer: 'B' } },
      ],
    },
  })).value;
  const algoExam = (await call('admin', '/api/exams/import', {
    method: 'POST',
    status: 201,
    data: {
      title: '算法分组测验',
      track: 'algorithm',
      teamId: 'algorithm',
      scope: 'all',
      status: 'published',
      hasPractical: false,
      questions: [
        { section: 'written', type: 'single_choice', title: '算法题1', points: 100, config: { options: ['A', 'B'], correctAnswer: 'A' } },
      ],
    },
  })).value;

  // Force legacy show_score_after_submit = 1 directly in SQLite to ensure backend still blocks score leaks on pre-existing DB rows!
  const dbLegacy = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    dbLegacy.prepare('UPDATE exams SET show_score_after_submit=1 WHERE id=?').run(embExam.exam.id);
  } finally {
    dbLegacy.close();
  }

  // 1. Verify /api/exams/scores-center returns group metadata & proper permissions
  const adminScores = (await call('admin', '/api/exams/scores-center')).value;
  assert.equal(adminScores.permissions.canManageAll, true);
  assert.ok(Array.isArray(adminScores.tracks) && adminScores.tracks.some((tr) => tr.id === 'embedded') && adminScores.tracks.some((tr) => tr.id === 'mechanical'));
  assert.ok(Array.isArray(adminScores.teams) && adminScores.teams.some((tm) => tm.id === 'embedded'));
  assert.equal(adminScores.managedExams.length, 3);
  assert.deepEqual(
    adminScores.managedExams.map((e) => e.track).sort(),
    ['algorithm', 'embedded', 'mechanical'],
  );

  const ctrlScores = (await call('ctrllead', '/api/exams/scores-center')).value;
  assert.equal(ctrlScores.permissions.canManageAll, false);
  assert.ok(ctrlScores.permissions.ledTeamIds.includes('embedded'));
  assert.equal(ctrlScores.managedExams.length, 1);
  assert.equal(ctrlScores.managedExams[0].id, embExam.exam.id);

  const mechScores = (await call('mechlead', '/api/exams/scores-center')).value;
  assert.equal(mechScores.permissions.canManageAll, false);
  assert.ok(mechScores.permissions.ledTeamIds.includes('mechanical'));
  assert.equal(mechScores.managedExams.length, 1);
  assert.equal(mechScores.managedExams[0].id, mechExam.exam.id);

  // Regular candidate cannot enter scores-center at all
  await call('cand', '/api/exams/scores-center', { status: 403 });

  // 2. Both ordinary candidate & cross-team leader (mechlead) take ctrllead's embedded exam
  const qChoice = embExam.questions.find((q) => q.type === 'single_choice');
  const qShort = embExam.questions.find((q) => q.type === 'short_answer');

  for (const userKey of ['cand', 'mechlead']) {
    const start = (await call(userKey, `/api/exams/${embExam.exam.id}/start`, { method: 'POST', data: {}, status: 201 })).value;
    const aid = start.attempt.id;
    const sub = (await call(userKey, `/api/exams/attempts/${aid}/submit`, {
      method: 'POST',
      data: {
        drafts: {
          [qChoice.id]: { selected: 'A' },
          [qShort.id]: { text: `${userKey} 简答` },
        },
      },
    })).value;
    assert.equal(sub.attempt.autoScore, null);
    assert.equal(sub.attempt.manualScore, null);
    assert.equal(sub.attempt.totalScore, null);

    // Approve and grade via ctrllead
    await call('ctrllead', `/api/exams/${embExam.exam.id}/attempts/${aid}/approve`, {
      method: 'POST',
      data: { decision: 'approved', note: '通过' },
    });
    const graded = (await call('ctrllead', `/api/exams/${embExam.exam.id}/attempts/${aid}/grade`, {
      method: 'PUT',
      data: {
        scores: { [qShort.id]: userKey === 'cand' ? 35 : 30 },
        notes: { [qShort.id]: '内部评语不可向考生泄露' },
        graderComment: '总评不可向考生泄露',
        markGraded: true,
      },
    })).value;
    assert.equal(graded.attempt.totalScore, userKey === 'cand' ? 95 : 90);

    // Verify neither candidate nor cross-team leader can see scores/comments even with legacy show_score_after_submit=1 or ?manage=1!
    const selfAttempt = (await call(userKey, `/api/exams/attempts/${aid}`)).value;
    assert.equal(selfAttempt.exam.showScoreAfterSubmit, false);
    assert.equal(selfAttempt.attempt.autoScore, null);
    assert.equal(selfAttempt.attempt.manualScore, null);
    assert.equal(selfAttempt.attempt.totalScore, null);
    assert.equal(selfAttempt.attempt.graderComment, '');
    assert.equal(selfAttempt.answers[qChoice.id].autoScore, null);
    assert.equal(selfAttempt.answers[qShort.id].manualScore, null);
    assert.equal(selfAttempt.answers[qShort.id].graderNote, '');

    const selfManageAttempt = (await call(userKey, `/api/exams/attempts/${aid}?manage=1`)).value;
    assert.equal(selfManageAttempt.attempt.totalScore, null);
    assert.equal(selfManageAttempt.attempt.graderComment, '');

    const selfBriefing = (await call(userKey, `/api/exams/${embExam.exam.id}`)).value;
    assert.equal(selfBriefing.exam.showScoreAfterSubmit, false);
    assert.equal(selfBriefing.exam.myAttempt.totalScore, null);

    const selfLobby = (await call(userKey, '/api/exams')).value;
    const myCard = selfLobby.exams.find((e) => e.id === embExam.exam.id);
    assert.equal(myCard.myAttempt.totalScore, null);

    // Neither cand nor mechlead can view embedded exam's ranking/attempts/CSV
    await call(userKey, `/api/exams/${embExam.exam.id}/attempts`, { status: 403 });
    await call(userKey, `/api/exams/${embExam.exam.id}/grades.csv`, { status: 403 });
  }

  // Manager (ctrllead & admin) CAN view complete scores & rankings
  const embAttempts = (await call('ctrllead', `/api/exams/${embExam.exam.id}/attempts`)).value;
  assert.equal(embAttempts.attempts.length, 2);
  assert.deepEqual(
    embAttempts.attempts.map((a) => a.totalScore).sort((a, b) => b - a),
    [95, 90],
  );
  // Keep algoExam referenced cleanly
  assert.ok(algoExam.exam.id);
});

test('exam authoring tabs and question editor modal guard against backdrop flash-dismissal, GPU blur/scale crashes, and cached DOM clobbering (Issue #5)', async () => {
  const { createModalController, cloneData } = await import('../ui/core/modal.js');
  const { runSafeNav } = await import('../exams/modules/workspace-shell.js');
  const { builderRenderSignature } = await import('../exams/modules/view-builder.js');
  const modalJs = await readFile(new URL('../ui/core/modal.js', import.meta.url), 'utf8');
  const shellJs = await readFile(new URL('../exams/modules/workspace-shell.js', import.meta.url), 'utf8');
  const stylesCss = await readFile(new URL('../exams/styles.css', import.meta.url), 'utf8');

  // 1. ui/core/modal.js defaults allowBackdropClose = false, enforces pointerdown + e.detail > 0 + >260ms guard, and cloneData avoids structuredClone
  assert.equal(/\bstructuredClone\b/.test(modalJs), false, 'ui/core/modal.js must not use structuredClone');
  assert.deepEqual(cloneData({ a: 1, nested: [2, 3] }), { a: 1, nested: [2, 3] });

  let nowMs = 10_000;
  const listeners = new Map();
  const overlay = {
    hidden: true,
    innerHTML: '',
    classList: {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      toggle(c, f) { if (f) this.set.add(c); else this.set.delete(c); },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, evt) {
      for (const fn of [...(listeners.get(type) || [])]) fn(evt);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const modal = createModalController({
    overlayEl: overlay,
    doc: { addEventListener() {}, removeEventListener() {}, activeElement: null },
    raf: (fn) => fn(),
    now: () => nowMs,
    closeDelayMs: 0,
  });

  // Default allowBackdropClose = false must never close on overlay click even after >260ms
  modal.open({ title: '添加题目', bodyHtml: '<p>body</p>' });
  nowMs += 500;
  overlay.dispatch('pointerdown', { target: overlay });
  overlay.dispatch('click', { target: overlay, detail: 1 });
  assert.equal(modal.isOpen(), true, 'default allowBackdropClose=false must block backdrop dismissal');
  modal.close({ immediate: true });

  // allowBackdropClose = true still blocks clicks within 260ms, clicks without backdrop pointerdown, and detail===0
  modal.open({ title: '导出 JSON', bodyHtml: '<p>json</p>', allowBackdropClose: true });
  nowMs += 200;
  overlay.dispatch('pointerdown', { target: overlay });
  overlay.dispatch('click', { target: overlay, detail: 1 });
  assert.equal(modal.isOpen(), true, 'backdrop click within 260ms must be ignored');

  nowMs += 200; // total 400ms > 260ms
  overlay.dispatch('pointerdown', { target: {} }); // pointerdown inside dialog, released on backdrop
  overlay.dispatch('click', { target: overlay, detail: 1 });
  assert.equal(modal.isOpen(), true, 'drag-release onto backdrop without backdrop pointerdown must not close modal');

  overlay.dispatch('pointerdown', { target: overlay });
  overlay.dispatch('click', { target: overlay, detail: 0 });
  assert.equal(modal.isOpen(), true, 'synthetic click (detail === 0) must not close modal');

  overlay.dispatch('pointerdown', { target: overlay });
  overlay.dispatch('click', { target: overlay, detail: 1 });
  assert.equal(modal.isOpen(), false, 'genuine pointerdown + click after >260ms closes allowBackdropClose modal');

  // 2. Switching to "编写试题" tab uses runSafeNav and builderRenderSignature so background refresh never detaches active authoring DOM or throws unhandled rejections
  assert.equal(typeof runSafeNav, 'function');
  assert.match(shellJs, /target === 'author' && state\.view !== 'builder'\)\s*runSafeNav\(\(\) => nav\.openBuilder\(\), 'author'\)/);
  const safeRes = await runSafeNav(() => Promise.reject(new Error('network blip')), 'author');
  assert.equal(safeRes.ok, false);
  assert.equal(safeRes.error.message, 'network blip');

  const sampleCenter = {
    selectedPaperId: 'p1',
    papers: [{ id: 'p1', title: '电控试卷', updatedAt: '2026-01-01T00:00:00Z', writtenCount: 2, practicalCount: 1, publishedCount: 0 }],
  };
  const sampleBuilder = { paper: { id: 'p1', title: '电控试卷' }, questions: [{ id: 'q1', title: 'PID' }] };
  const sigA = builderRenderSignature(sampleCenter, sampleBuilder);
  const sigB = builderRenderSignature(cloneData(sampleCenter), cloneData(sampleBuilder));
  const sigC = builderRenderSignature(sampleCenter, { ...sampleBuilder, questions: [{ id: 'q1', title: 'PID v2' }] });
  assert.ok(sigA.length > 10);
  assert.equal(sigA, sigB, 'identical authoring snapshots must produce identical render signatures');
  assert.notEqual(sigA, sigC, 'mutated questions must produce a distinct render signature');

  // 3. .exam-modal-root and .exam-modal-box must NOT use backdrop-filter or scale/translate3d transforms (prevents Edge/WebView2 GPU crash & native <select> popup misalignment)
  const strippedCss = stylesCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/backdrop-filter/.test(strippedCss), false, 'exams/styles.css must not apply backdrop-filter on full-screen modal/gate overlays');
  const modalBoxBlock = strippedCss.match(/\.exam-modal-box\s*\{[\s\S]*?\}/)?.[0] || '';
  assert.equal(/scale\(|translate3d\(/.test(modalBoxBlock), false, '.exam-modal-box must not apply scale/translate3d transforms');
});
