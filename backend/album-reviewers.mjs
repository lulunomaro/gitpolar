// Album reviewers are the creator plus any explicitly delegated co-reviewers.
// Pure database helpers keep this module usable from both the main server and git hooks.
export function ensureAlbumReviewersSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS album_reviewers (
      repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(repo_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS album_reviewers_user
      ON album_reviewers(user_id, repo_id);
  `);
}

function hasTable(database, name) {
  return Boolean(
    database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
  );
}

export function isAlbumReviewer(database, repo, userId) {
  if (!repo?.id || repo.kind !== 'album') return false;
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) return false;
  if (id === Number(repo.creator_id)) return true;
  if (!hasTable(database, 'album_reviewers')) return false;
  return Boolean(
    database
      .prepare('SELECT 1 FROM album_reviewers WHERE repo_id=? AND user_id=?')
      .get(repo.id, id)
  );
}

export function listAlbumReviewers(database, repo) {
  if (!repo?.id) return [];
  const result = [];
  const creator = database
    .prepare('SELECT id,username,display_name AS name FROM users WHERE id=?')
    .get(repo.creator_id);
  if (creator) {
    result.push({
      id: creator.id,
      username: creator.username,
      name: creator.name || creator.username,
      isPrimary: true,
    });
  }
  if (hasTable(database, 'album_reviewers')) {
    const rows = database
      .prepare(
        `SELECT u.id,u.username,u.display_name AS name
         FROM album_reviewers ar
         JOIN users u ON u.id=ar.user_id
         WHERE ar.repo_id=? AND u.id<>?
         ORDER BY u.id`
      )
      .all(repo.id, repo.creator_id);
    for (const row of rows) {
      result.push({
        id: row.id,
        username: row.username,
        name: row.name || row.username,
        isPrimary: false,
      });
    }
  }
  return result;
}
