import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const scriptPath = resolve(import.meta.dirname, '..', 'deploy', 'ubuntu', 'gitpolar-backup.py');
const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';

function relaxPermissionsForWindowsCleanup(dir) {
  try {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) {
        relaxPermissionsForWindowsCleanup(target);
      } else {
        try { chmodSync(target, 0o600); } catch {}
      }
    }
  } catch {}
}

test('gitpolar-backup creates online WAL-safe snapshot, verifies SHA256 + integrity, and preserves all legacy backups', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'gitpolar-backup-test-'));
  let db = null;
  try {
    const dbPath = join(workDir, 'gitpolar.sqlite');
    const backupRoot = join(workDir, 'backups');
    const releasesDir = join(workDir, 'releases');

    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);');
    db.prepare('INSERT INTO items (name) VALUES (?), (?)').run('bolt-m3', 'carbon-plate');
    // Keep connection open in WAL mode while hot backup runs to prove online non-blocking backup!

    // Simulate a legacy flat backup file that MUST never be deleted or modified
    execFileSync(pythonCmd, ['-c', `import pathlib; p=pathlib.Path(${JSON.stringify(backupRoot)}); p.mkdir(parents=True, exist_ok=True); (p/'legacy-20261201.sqlite').write_bytes(b'legacy-keep')`]);
    execFileSync(pythonCmd, ['-c', `import pathlib; p=pathlib.Path(${JSON.stringify(releasesDir)}); (p/'rel-old-1').mkdir(parents=True, exist_ok=True)`]);

    const commonArgs = [
      scriptPath,
      '--db-path', dbPath,
      '--backup-root', backupRoot,
      '--releases-dir', releasesDir,
      '--current-link', join(releasesDir, 'rel-old-1'),
      '--etc-dir', join(workDir, 'nonexistent-etc'),
    ];

    const createOut = JSON.parse(
      execFileSync(pythonCmd, [...commonArgs, 'create', '--tag', 'unit-test-baseline'], { encoding: 'utf8' }),
    );
    assert.equal(createOut.integrity, 'ok');
    assert.equal(createOut.table_count, 1);
    assert.equal(createOut.total_rows, 2);
    assert.ok(existsSync(join(createOut.snapshot_dir, 'gitpolar.sqlite')));
    assert.ok(existsSync(join(createOut.snapshot_dir, 'manifest.json')));
    assert.ok(existsSync(join(createOut.snapshot_dir, 'SHA256SUMS')));

    // Verify snapshot checksums + PRAGMA integrity_check
    const verifyOut = JSON.parse(
      execFileSync(pythonCmd, [...commonArgs, 'verify', createOut.snapshot_dir], { encoding: 'utf8' }),
    );
    assert.equal(verifyOut.verified, true);
    assert.equal(verifyOut.checksums, 'ok');
    assert.equal(verifyOut.total_rows, 2);

    // Create a second snapshot with the same tag and verify zero deletion / zero overwrite
    db.prepare('INSERT INTO items (name) VALUES (?)').run('bearing-608');
    const secondOut = JSON.parse(
      execFileSync(pythonCmd, [...commonArgs, 'create', '--tag', 'unit-test-baseline'], { encoding: 'utf8' }),
    );
    assert.notEqual(secondOut.snapshot_dir, createOut.snapshot_dir);
    assert.equal(secondOut.total_rows, 3);

    // List and verify legacy file + both snapshots + old release are 100% preserved
    const listOut = JSON.parse(
      execFileSync(pythonCmd, [...commonArgs, 'list'], { encoding: 'utf8' }),
    );
    assert.equal(listOut.retention_policy, 'keep_all_never_delete');
    assert.equal(listOut.preserved_legacy_backups_count, 1);
    assert.equal(listOut.structured_snapshots_count, 2);
    assert.equal(listOut.preserved_releases_count, 1);
    assert.ok(existsSync(join(backupRoot, 'legacy-20261201.sqlite')));
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
    if (process.platform === 'win32') {
      relaxPermissionsForWindowsCleanup(workDir);
    }
    rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
