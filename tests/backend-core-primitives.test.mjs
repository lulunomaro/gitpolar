import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));

// 在导入任何访问 store.mjs / config.mjs 的后端模块前，将 DATA_DIR 指向独立临时目录，严禁污染工作区
const isolatedDataDir = await mkdtemp(join(tmpdir(), 'gitpolar-core-primitives-'));
process.env.DATA_DIR = isolatedDataDir;
process.env.BULK_DATA_DIR = isolatedDataDir;
process.env.NODE_ENV = 'test';
process.env.AUTH_PROVIDER = 'local';

const storeMod = await import('../backend/store.mjs');
const collabStoreMod = await import('../backend/collab-store.mjs');
const txMod = await import('../backend/core/tx.mjs');
const migrationsMod = await import('../backend/core/migrations.mjs');
const schemaOrgMod = await import('../backend/core/schema-org.mjs');
const authzMod = await import('../backend/core/authz.mjs');
const jsonMod = await import('../backend/core/json.mjs');
const routerMod = await import('../backend/core/router.mjs');
const uploadMod = await import('../backend/core/upload.mjs');
const leaseWorkerMod = await import('../backend/core/lease-worker.mjs');

const { db } = storeMod;
const {
  runTx,
  runReadTx,
  withSavepoint,
  afterCommit,
  afterCommitOnce,
  isInTransaction,
} = txMod;
const {
  ensureMigrationsTable,
  hasMigration,
  runMigrationOnce,
  hasColumn,
  hasTable,
  ensureColumn,
} = migrationsMod;
const { ensureOrgCoreTables } = schemaOrgMod;
const { isFullSiteAdmin, isTeamMember, isRestrictedAccount } = authzMod;
const { safeJsonParse } = jsonMod;
const { createRouter } = routerMod;
const {
  BLOCKED_UPLOAD_EXTENSIONS,
  createUploadGate,
  sanitizeFileName,
  extractFileExt,
  normalizeExtensionList,
  isAllowedUploadExt,
  parseMultipartUploadToFile,
  streamStoredFile,
  safeZipSegment,
  csvEscape,
} = uploadMod;
const { createLeaseWorker } = leaseWorkerMod;

after(async () => {
  try {
    db.close();
  } catch {
    // 忽略关闭异常
  }
  await rm(isolatedDataDir, { recursive: true, force: true, maxRetries: 5 });
});

test('tx.mjs: synchronous transactions, async guard, safe rollback, nested savepoints, and afterCommit hooks', async (t) => {
  db.exec('CREATE TABLE test_tx_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');

  await t.test('commits root write/read transactions and tracks isInTransaction', () => {
    assert.equal(isInTransaction(), false);
    const insertedId = runTx(() => {
      assert.equal(isInTransaction(), true);
      const res = db.prepare('INSERT INTO test_tx_items(label) VALUES(?)').run('alpha');
      return Number(res.lastInsertRowid);
    });
    assert.equal(isInTransaction(), false);
    assert.equal(insertedId, 1);

    const rows = runReadTx(() => {
      assert.equal(isInTransaction(), true);
      return db.prepare('SELECT label FROM test_tx_items ORDER BY id').all();
    });
    assert.equal(isInTransaction(), false);
    assert.deepEqual(rows.map((r) => r.label), ['alpha']);
    assert.equal(collabStoreMod.transaction(() => db.prepare('SELECT COUNT(*) AS n FROM test_tx_items').get().n), 1);
  });

  await t.test('rejects async/thenable callbacks immediately and rolls back changes', () => {
    assert.throws(
      () =>
        runTx(async () => {
          db.prepare('INSERT INTO test_tx_items(label) VALUES(?)').run('must-not-persist');
          return 'bad';
        }),
      {
        name: 'TypeError',
        message: /transaction callback must be synchronous/,
      },
    );
    assert.equal(isInTransaction(), false);
    const labels = db.prepare('SELECT label FROM test_tx_items').all().map((r) => r.label);
    assert.deepEqual(labels, ['alpha']);

    // Savepoint 内部误传 async 同样必须局部回滚并抛出 TypeError
    runTx(() => {
      db.prepare('INSERT INTO test_tx_items(label) VALUES(?)').run('outer-ok');
      assert.throws(
        () =>
          withSavepoint(async () => {
            db.prepare('INSERT INTO test_tx_items(label) VALUES(?)').run('sp-async-bad');
          }),
        TypeError,
      );
    });
    assert.deepEqual(
      db.prepare('SELECT label FROM test_tx_items ORDER BY id').all().map((r) => r.label),
      ['alpha', 'outer-ok'],
    );
  });

  await t.test('never masks original business error even if transaction already closed or rollback faults', () => {
    const bizErr = new Error('original-domain-failure');
    assert.throws(
      () =>
        runTx(() => {
          db.prepare('INSERT INTO test_tx_items(label) VALUES(?)').run('auto-rolled-back');
          // 模拟底层异常已提前终止 SQLite 事务（db.isTransaction === false）
          db.exec('ROLLBACK');
          throw bizErr;
        }),
      (err) => err === bizErr,
    );
    assert.equal(isInTransaction(), false);

    // 模拟 ROLLBACK 自身抛出非预期异常：记录 console.error 并重抛原始业务错误
    const origExec = db.exec.bind(db);
    const origConsoleError = console.error;
    const errorLogs = [];
    console.error = (...args) => errorLogs.push(args.join(' '));
    db.exec = (sql) => {
      if (sql === 'ROLLBACK') {
        origExec('ROLLBACK');
        throw new Error('simulated disk rollback warning');
      }
      return origExec(sql);
    };
    try {
      const domainErr2 = new Error('primary-business-exception');
      assert.throws(
        () =>
          runTx(() => {
            db.prepare('INSERT INTO test_tx_items(label) VALUES(?)').run('rollback-fault-item');
            throw domainErr2;
          }),
        (err) => err === domainErr2,
      );
      assert.equal(errorLogs.some((line) => line.includes('simulated disk rollback warning')), true);
    } finally {
      db.exec = origExec;
      console.error = origConsoleError;
    }
  });

  await t.test('supports nested SAVEPOINT partial rollback and FIFO afterCommit / afterCommitOnce merging', () => {
    const events = [];

    runTx(() => {
      afterCommit(() => {
        assert.equal(isInTransaction(), false);
        events.push('root-1');
      });
      afterCommitOnce('wake-queue', () => events.push('wake-from-root'));

      // 失败的保存点：数据库写入与子帧钩子全部丢弃，且不占用父帧未注册过的 once key
      assert.throws(() => {
        withSavepoint(() => {
          db.prepare('INSERT INTO test_tx_items(label) VALUES(?)').run('discarded-sp');
          afterCommit(() => events.push('discarded-hook'));
          afterCommitOnce('sp-only-key', () => events.push('discarded-once'));
          throw new Error('abort-savepoint');
        });
      }, /abort-savepoint/);

      // 成功的保存点：写入与钩子合并至父帧，重复 key 自动去重，先前已回滚的 sp-only-key 可重新注册
      withSavepoint(() => {
        db.prepare('INSERT INTO test_tx_items(label) VALUES(?)').run('kept-sp');
        afterCommitOnce('wake-queue', () => events.push('duplicate-wake-must-skip'));
        afterCommitOnce('sp-only-key', () => events.push('kept-sp-once'));
        afterCommit(() => events.push('kept-sp-hook'));
      });

      // 钩子抛错不得导致已提交数据回滚，也不得中断后续钩子
      afterCommit(() => {
        events.push('throwing-hook');
        throw new Error('hook-boom');
      });
      afterCommit(() => events.push('root-final'));

      // 提交前任何钩子均未执行
      assert.deepEqual(events, []);
    });

    assert.deepEqual(events, [
      'root-1',
      'wake-from-root',
      'kept-sp-once',
      'kept-sp-hook',
      'throwing-hook',
      'root-final',
    ]);
    const labels = db.prepare('SELECT label FROM test_tx_items ORDER BY id').all().map((r) => r.label);
    assert.equal(labels.includes('discarded-sp'), false);
    assert.equal(labels.includes('kept-sp'), true);

    // 事务外调用 afterCommit 立即执行（安全降级）
    let immediateRan = false;
    afterCommit(() => {
      immediateRan = true;
    });
    assert.equal(immediateRan, true);
  });
});

test('migrations.mjs & schema-org.mjs: identifier whitelist, atomic migrations, org tables, and cyclic import safety', async (t) => {
  await t.test('validates SQL identifiers strictly and adds columns idempotently', () => {
    db.exec('CREATE TABLE test_mig_tbl (id INTEGER PRIMARY KEY)');
    assert.equal(hasTable('test_mig_tbl'), true);
    assert.equal(hasTable('non_existent_tbl'), false);
    assert.equal(hasColumn('test_mig_tbl', 'extra_note'), false);

    assert.equal(ensureColumn('test_mig_tbl', 'extra_note', "TEXT NOT NULL DEFAULT ''"), true);
    assert.equal(hasColumn('test_mig_tbl', 'extra_note'), true);
    assert.equal(ensureColumn('test_mig_tbl', 'extra_note', "TEXT NOT NULL DEFAULT ''"), false);

    for (const bad of ['', '123bad', 'users; DROP TABLE users', 'col-name', 'tbl.col', 'a b']) {
      assert.throws(() => hasTable(bad), TypeError);
      assert.throws(() => hasColumn(bad, 'id'), TypeError);
      assert.throws(() => hasColumn('test_mig_tbl', bad), TypeError);
      assert.throws(() => ensureColumn('test_mig_tbl', bad, 'TEXT'), TypeError);
    }
    assert.throws(
      () => ensureColumn('test_mig_tbl', 'valid_col', 'TEXT; DROP TABLE test_mig_tbl'),
      TypeError,
    );
  });

  await t.test('runs versioned migrations exactly once and rolls back failed or async migrations', () => {
    ensureMigrationsTable();
    assert.equal(hasMigration('test_v1_init'), false);

    let runs = 0;
    const first = runMigrationOnce('test_v1_init', () => {
      runs++;
      db.prepare("INSERT INTO test_mig_tbl(extra_note) VALUES('migrated')").run();
      return 42;
    });
    assert.deepEqual(first, { applied: true, result: 42 });
    assert.equal(hasMigration('test_v1_init'), true);

    const second = runMigrationOnce('test_v1_init', () => {
      runs++;
      return 99;
    });
    assert.deepEqual(second, { applied: false, result: undefined });
    assert.equal(runs, 1);

    assert.throws(() => {
      runMigrationOnce('test_v2_fail', () => {
        db.prepare("INSERT INTO test_mig_tbl(extra_note) VALUES('rolled-back')").run();
        throw new Error('migration-failed');
      });
    }, /migration-failed/);
    assert.equal(hasMigration('test_v2_fail'), false);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM test_mig_tbl WHERE extra_note = 'rolled-back'").get().n,
      0,
    );

    assert.throws(() => {
      runMigrationOnce('test_v3_async', async () => 'nope');
    }, TypeError);
    assert.equal(hasMigration('test_v3_async'), false);
  });

  await t.test('ensureOrgCoreTables creates all 7 org tables and recovers if a table is dropped', () => {
    assert.equal(hasTable('pc_chiefs'), true);
    assert.equal(hasTable('pc_cainiao_managers'), true);
    ensureOrgCoreTables();
    const requiredOrgTables = [
      'pc_teams',
      'pc_assignments',
      'pc_routing',
      'org_team_members',
      'org_team_exclusions',
      'pc_chiefs',
      'pc_cainiao_managers',
    ];
    for (const tbl of requiredOrgTables) {
      assert.equal(hasTable(tbl), true, `expected ${tbl} to exist after store bootstrap`);
    }
    assert.ok(db.prepare("SELECT 1 FROM pc_teams WHERE id = 'mechanical'").get());
    assert.ok(db.prepare("SELECT 1 FROM pc_teams WHERE id = ''").get());
    assert.ok(db.prepare('SELECT 1 FROM pc_routing WHERE id = 1').get());
    assert.ok(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'site_administrators'").get(),
    );

    // 验证不依赖静态模块布尔缓存：删除单表后再次调用 ensureOrgCoreTables 能够立即自愈重建
    db.exec('DROP TABLE pc_cainiao_managers');
    assert.equal(hasTable('pc_cainiao_managers'), false);
    ensureOrgCoreTables();
    assert.equal(hasTable('pc_cainiao_managers'), true);
  });

  await t.test('entry-module import order immunity across store.mjs, tx.mjs, migrations.mjs, and schema-org.mjs', async () => {
    for (const entry of [
      './backend/core/tx.mjs',
      './backend/core/migrations.mjs',
      './backend/core/schema-org.mjs',
      './backend/store.mjs',
    ]) {
      const subDir = await mkdtemp(join(tmpdir(), 'gitpolar-import-order-'));
      try {
        const { stdout } = await execFileAsync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `const m = await import(${JSON.stringify(entry)}); const s = await import('./backend/store.mjs'); s.db.close(); console.log(Object.keys(m).sort().join(','));`,
          ],
          {
            cwd: repoRoot,
            windowsHide: true,
            env: {
              ...process.env,
              DATA_DIR: subDir,
              BULK_DATA_DIR: subDir,
              NODE_ENV: 'test',
              AUTH_PROVIDER: 'local',
            },
          },
        );
        assert.ok(stdout.trim().length > 0);
      } finally {
        await rm(subDir, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });
});

test('authz.mjs: isFullSiteAdmin, isTeamMember, and isRestrictedAccount predicates', () => {
  assert.equal(isFullSiteAdmin(null), false);
  assert.equal(isFullSiteAdmin(undefined), false);
  assert.equal(isFullSiteAdmin('admin'), false);
  assert.equal(isFullSiteAdmin({ role: 'writer' }), false);
  assert.equal(isFullSiteAdmin({ role: 'admin' }), true);
  assert.equal(isFullSiteAdmin({ role: 'admin', personalOnly: true }), false);
  assert.equal(isFullSiteAdmin({ role: 'reader', personalOnly: true, superAdmin: true }), true);

  // 北理学习队员与代理公司账号绝对不是站点管理员（即使混入 role=admin 或 superAdmin=true）
  assert.equal(isFullSiteAdmin({ role: 'admin', superAdmin: true, bitLearner: true }), false);
  assert.equal(isFullSiteAdmin({ role: 'admin', superAdmin: true, agency: true }), false);

  assert.equal(isTeamMember(null), false);
  assert.equal(isTeamMember({ role: 'writer' }), true);
  assert.equal(isTeamMember({ role: 'writer', bitLearner: true }), true);
  assert.equal(isTeamMember({ role: 'writer', personalOnly: true }), false);
  assert.equal(isTeamMember({ role: 'writer', agency: true }), false);

  assert.equal(isRestrictedAccount(null), true);
  assert.equal(isRestrictedAccount({ role: 'writer' }), false);
  assert.equal(isRestrictedAccount({ role: 'writer', personalOnly: true }), true);
  assert.equal(isRestrictedAccount({ role: 'writer', agency: true }), true);
  assert.equal(isRestrictedAccount({ role: 'writer', bitLearner: true }), true);
});

test('json.mjs: safeJsonParse handles empty inputs silently and throttles corrupted JSON warnings per context', () => {
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const fallback = { ok: false };
    assert.equal(safeJsonParse(null, fallback, 'test.empty'), fallback);
    assert.equal(safeJsonParse(undefined, fallback, 'test.empty'), fallback);
    assert.equal(safeJsonParse('', fallback, 'test.empty'), fallback);
    assert.equal(safeJsonParse(Buffer.alloc(0), fallback, 'test.empty'), fallback);
    assert.deepEqual(safeJsonParse('{"count":3}', fallback, 'test.valid'), { count: 3 });
    assert.equal(warnings.length, 0);

    for (let i = 0; i < 20; i++) {
      assert.equal(safeJsonParse('{corrupted', fallback, 'test.dirty.colA'), fallback);
    }
    const colAWarns = warnings.filter((w) => w.includes('test.dirty.colA'));
    assert.equal(colAWarns.length, 5, 'should throttle after 5 warnings per context');

    assert.equal(safeJsonParse('[broken', fallback, 'test.dirty.colB'), fallback);
    const colBWarns = warnings.filter((w) => w.includes('test.dirty.colB'));
    assert.equal(colBWarns.length, 1, 'independent context should still emit warning');
  } finally {
    console.warn = origWarn;
  }
});

test('router.mjs: static route O(1) priority over dynamic routes, regex constraints, dot escaping, and 405 option', async () => {
  const hits = [];
  const router = createRouter({ prefix: '/api/exams' });

  // 故意先注册宽泛动态路由，再注册静态路由，验证 staticRoutes 永远优先于 dynamicRoutes
  router
    .get('/:examId', (_req, _res, params, ctx) => {
      hits.push(['dynamic-exam', params.examId, ctx.actor]);
    })
    .delete('/:examId([a-f0-9-]+)', (_req, _res, params) => {
      hits.push(['delete-hex-exam', params.examId]);
    })
    .get('/:examId([a-f0-9-]+)/grades.csv', (_req, _res, params) => {
      hits.push(['grades-csv', params.examId]);
    })
    .on(['GET', 'HEAD'], '/papers/:paperId/assets/:assetId([a-f0-9-]+)', (req, _res, params) => {
      hits.push([req.method, params.paperId, params.assetId]);
    })
    .get('/', (_req, _res, _params, ctx) => {
      hits.push(['root-list', ctx.actor]);
    })
    .post('/', () => {
      hits.push(['root-create']);
    })
    .get('/papers', () => {
      hits.push(['static-papers']);
    })
    .get('/grading-center', () => {
      hits.push(['static-grading-center']);
    });

  assert.equal(await router.dispatch({ method: 'GET' }, {}, '/api/other/papers', {}), false);
  assert.equal(await router.dispatch({ method: 'GET' }, {}, '/api/exams', { actor: 'u1' }), true);
  assert.equal(await router.dispatch({ method: 'POST' }, {}, '/api/exams', {}), true);
  assert.equal(await router.dispatch({ method: 'GET' }, {}, '/api/exams/papers', { actor: 'u1' }), true);
  assert.equal(await router.dispatch({ method: 'GET' }, {}, '/api/exams/grading-center', { actor: 'u1' }), true);
  assert.equal(
    await router.dispatch({ method: 'GET' }, {}, '/api/exams/%E6%9C%BA%E6%A2%B0%E7%BB%84', { actor: 'u2' }),
    true,
  );
  assert.equal(await router.dispatch({ method: 'DELETE' }, {}, '/api/exams/dead-beef-01', {}), true);
  assert.equal(await router.dispatch({ method: 'DELETE' }, {}, '/api/exams/not_hex_id', {}), false);
  assert.equal(await router.dispatch({ method: 'GET' }, {}, '/api/exams/ab12/grades.csv', {}), true);
  assert.equal(await router.dispatch({ method: 'GET' }, {}, '/api/exams/ab12/gradesXcsv', {}), false);
  assert.equal(
    await router.dispatch({ method: 'HEAD' }, {}, '/api/exams/papers/p-1/assets/ff00-11', {}),
    true,
  );

  assert.deepEqual(hits, [
    ['root-list', 'u1'],
    ['root-create'],
    ['static-papers'],
    ['static-grading-center'],
    ['dynamic-exam', '机械组', 'u2'],
    ['delete-hex-exam', 'dead-beef-01'],
    ['grades-csv', 'ab12'],
    ['HEAD', 'p-1', 'ff00-11'],
  ]);

  // 验证可选 methodNotAllowed=true 抛出 405 并设置 Allow 头
  const strictRouter = createRouter({ prefix: '/api/strict', methodNotAllowed: true });
  strictRouter.get('/ping', () => {}).post('/ping', () => {});
  const headers = {};
  await assert.rejects(
    () =>
      strictRouter.dispatch(
        { method: 'DELETE' },
        { setHeader: (k, v) => { headers[k] = v; } },
        '/api/strict/ping',
        {},
      ),
    (err) => err.status === 405 && headers.Allow === 'GET, POST',
  );
});

test('upload.mjs: concurrency gate, extension safety, streaming multipart parser, and Range/preview streaming', async (t) => {
  await t.test('upload gate enforces concurrency limit and releases slots on failure', async () => {
    const gate = createUploadGate(2);
    let releaseFirst;
    const first = gate.run(
      () =>
        new Promise((resolve) => {
          releaseFirst = resolve;
        }),
    );
    let releaseSecond;
    const second = gate.run(
      () =>
        new Promise((resolve) => {
          releaseSecond = resolve;
        }),
    );
    await assert.rejects(() => gate.run(async () => 'third'), (err) => err.status === 429);
    releaseFirst();
    await first;
    await assert.rejects(
      () =>
        gate.run(async () => {
          throw new Error('slot-error');
        }),
      /slot-error/,
    );
    assert.equal(gate.active, 1);
    releaseSecond();
    await second;
    assert.equal(gate.active, 0);
  });

  await t.test('extension normalization, blocking, filename sanitization, zip segments, and CSV escaping', () => {
    assert.equal(BLOCKED_UPLOAD_EXTENSIONS.has('.exe'), true);
    assert.equal(isAllowedUploadExt('trojan.EXE', ['.exe', '.c']), false);
    assert.equal(isAllowedUploadExt('main.c', ['.c', '.h']), true);
    assert.equal(isAllowedUploadExt('bundle.tar.gz', ['.tar.gz']), true);
    assert.equal(extractFileExt('Archive.TAR.GZ'), '.tar.gz');
    assert.equal(sanitizeFileName('..//evil\\name\r\n.c'), '_evil_name_.c');
    assert.equal(safeZipSegment('../Alice:Bob*Test?'), '_Alice_Bob_Test_');
    assert.equal(csvEscape('=CMD("calc")'), `"'=CMD(""calc"")"`);
    assert.deepEqual(
      normalizeExtensionList('c, .py, .exe', { all: { extensions: ['.txt'] } }, 'all'),
      ['.c', '.py'],
    );
  });

  await t.test('parseMultipartUploadToFile and streamStoredFile (attachment, inline Range 206, text preview)', async () => {
    const boundary = '----GitpolarTestBoundary7MA4YWxk';
    const content = Buffer.from('int main(void) {\n  return 0;\n}\n', 'utf8');
    const expectedSha = createHash('sha256').update(content).digest('hex');

    const buildMultipartChunks = (fileBuf) => {
      const bodyBuf = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="questionId"\r\n\r\nq-42\r\n` +
            `--${boundary}\r\nContent-Disposition: form-data; name="ignored"\r\n\r\nskip\r\n` +
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename*=UTF-8''${encodeURIComponent('电机控制.c')}\r\nContent-Type: text/x-c\r\n\r\n`,
          'utf8',
        ),
        fileBuf,
        Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
      ]);
      // 切成极小分片（7 字节）以彻底验证跨分片边界状态机
      const slices = [];
      for (let i = 0; i < bodyBuf.length; i += 7) {
        slices.push(bodyBuf.subarray(i, i + 7));
      }
      return slices;
    };

    const tmpFile = join(isolatedDataDir, 'upload-test.c');
    const reqOk = Object.assign(Readable.from(buildMultipartChunks(content)), {
      headers: { 'content-type': `multipart/form-data; boundary="${boundary}"` },
    });
    const parsed = await parseMultipartUploadToFile(reqOk, tmpFile, {
      maxFileBytes: null,
      allowedFields: new Set(['questionId']),
    });
    assert.deepEqual(parsed.fields, { questionId: 'q-42' });
    assert.equal(parsed.fileName, '电机控制.c');
    assert.equal(parsed.sizeBytes, content.length);
    assert.equal(parsed.sha256, expectedSha);
    assert.deepEqual(await readFile(tmpFile), content);

    // 验证单文件上限（exams 模式）超限时返回 413 并自动清理临时文件
    const tmpOversize = join(isolatedDataDir, 'upload-oversize.bin');
    const reqTooBig = Object.assign(Readable.from(buildMultipartChunks(Buffer.alloc(2048, 0x61))), {
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    await assert.rejects(
      () => parseMultipartUploadToFile(reqTooBig, tmpOversize, { maxFileBytes: 512 }),
      (err) => err.status === 413,
    );

    // 验证 streamStoredFile：文本预览 + 视频 Range 206
    const collectResponse = () => {
      let status = 200;
      let resHeaders = {};
      const chunks = [];
      const res = new Writable({
        write(chunk, _enc, cb) {
          chunks.push(Buffer.from(chunk));
          cb();
        },
      });
      res.writeHead = (code, hdrs = {}) => {
        status = code;
        resHeaders = { ...resHeaders, ...hdrs };
        return res;
      };
      const origEnd = res.end.bind(res);
      res.end = (chunk, ...rest) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return origEnd(...rest);
      };
      return {
        res,
        result: () => ({ status, headers: resHeaders, body: Buffer.concat(chunks) }),
      };
    };

    const previewSink = collectResponse();
    await streamStoredFile({ method: 'GET', headers: {} }, previewSink.res, tmpFile, '电机控制.c', {
      previewText: true,
      maxTextPreviewBytes: 16,
    });
    const previewOut = JSON.parse(previewSink.result().body.toString('utf8'));
    assert.equal(previewOut.truncated, true);
    assert.equal(previewOut.text, content.subarray(0, 16).toString('utf8'));

    const mp4Path = join(isolatedDataDir, 'clip.mp4');
    await writeFile(mp4Path, Buffer.from('0123456789ABCDEF', 'utf8'));
    const rangeSink = collectResponse();
    await streamStoredFile(
      { method: 'GET', headers: { range: 'bytes=4-9' } },
      rangeSink.res,
      mp4Path,
      'clip.mp4',
      { inline: true },
    );
    const rangeRes = rangeSink.result();
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers['Content-Type'], 'video/mp4');
    assert.equal(rangeRes.headers['Content-Range'], 'bytes 4-9/16');
    assert.equal(rangeRes.body.toString('utf8'), '456789');
  });
});

test('lease-worker.mjs: claiming, exponential backoff, scoped status/retry, expired lease recovery, and graceful stop', async () => {
  db.exec(`
    CREATE TABLE test_feishu_queue (
      id TEXT PRIMARY KEY,
      homework_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','failed','skipped')),
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,
      lease_until INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      app_id TEXT NOT NULL DEFAULT '',
      receive_id_type TEXT NOT NULL DEFAULT '',
      receive_id TEXT NOT NULL DEFAULT '',
      feishu_message_id TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT
    )
  `);

  const outcomes = new Map();
  let inFlightGate = null;

  const worker = createLeaseWorker({
    table: 'test_feishu_queue',
    scopeColumn: 'homework_id',
    includeTotalInStatus: true,
    logLabel: 'test lease worker',
    maxAttempts: 3,
    leaseMs: 5_000,
    pollIntervalMs: 60_000,
    baseRetryMs: 10_000,
    isConfigured: () => true,
    resolveApps: () => [{ appId: 'cli_test_app' }],
    deliverRow: async (row, apps, signal) => {
      if (inFlightGate) {
        await new Promise((resolve) => {
          signal.addEventListener('abort', resolve, { once: true });
          inFlightGate.notifyStarted();
        });
        if (signal.aborted) return { kind: 'aborted_lease' };
      }
      const plan = outcomes.get(row.id);
      if (typeof plan === 'function') return plan(row, apps, signal);
      return plan || {
        kind: 'sent',
        appId: apps[0].appId,
        receiveIdType: 'union_id',
        receiveId: `on_${row.id}`,
        messageId: `om_${row.id}`,
      };
    },
  });

  const ts = new Date().toISOString();
  const insert = db.prepare(`
    INSERT INTO test_feishu_queue(id, homework_id, status, attempts, lease_until, created_at)
    VALUES(?, ?, ?, ?, ?, ?)
  `);
  insert.run('n1', 'hw-a', 'pending', 0, 0, ts);
  insert.run('n2', 'hw-a', 'pending', 0, 0, ts);
  insert.run('n3', 'hw-b', 'pending', 0, 0, ts);
  // 模拟崩溃遗留的过期 sending 租约
  insert.run('n4', 'hw-b', 'sending', 1, Date.now() - 1000, ts);

  outcomes.set('n2', { kind: 'failed', errorMessage: 'rate limit temporary' });
  outcomes.set('n3', { kind: 'skipped', reason: '成员已退组' });

  const batch1 = await worker.flush();
  assert.equal(batch1.batchSent, 2); // n1 + 过期租约恢复的 n4
  assert.equal(batch1.batchFailed, 1); // n2
  assert.equal(batch1.batchSkipped, 1); // n3
  assert.equal(batch1.total, 4);

  const statusHwA = worker.getStatus('hw-a');
  assert.equal(statusHwA.total, 2);
  assert.equal(statusHwA.sent, 1);
  assert.equal(statusHwA.failed, 1);
  assert.equal(statusHwA.lastError, 'rate limit temporary');

  // n2 因退避窗口尚未到期，普通 flush 不会立即重发；调用 retry('hw-a') 后立即重置窗口并成功补发
  outcomes.set('n2', {
    kind: 'sent',
    appId: 'cli_test_app',
    receiveIdType: 'open_id',
    receiveId: 'ou_n2',
    messageId: 'om_n2',
  });
  const batchBeforeRetry = await worker.flush();
  assert.equal(batchBeforeRetry.batchSent, 0);

  const retriedHwA = await worker.retry('hw-a');
  assert.equal(retriedHwA.sent, 2);
  assert.equal(retriedHwA.failed, 0);

  // 验证 start() + stop() 优雅停机：触发 AbortController 中断在途投递且等待 activeFlush 收束
  insert.run('n5', 'hw-b', 'pending', 0, 0, ts);
  let startedResolve;
  const startedPromise = new Promise((resolve) => {
    startedResolve = resolve;
  });
  inFlightGate = { notifyStarted: startedResolve };

  const stopWorker = worker.start();
  await startedPromise;
  await stopWorker();
  inFlightGate = null;

  // 被优雅中断的 n5 保持 sending 租约而未被错误标为 failed
  const n5Row = db.prepare('SELECT status FROM test_feishu_queue WHERE id = ?').get('n5');
  assert.equal(n5Row.status, 'sending');
});
