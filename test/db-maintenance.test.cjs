'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { runMaintenance } = require('../tools/db-maintenance.cjs');

function createFixture(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    for (const table of ['memories', 'graph_nodes', 'graph_edges', 'graph_entries', 'messages', 'sessions']) {
      db.exec(`CREATE TABLE "${table}" (id INTEGER PRIMARY KEY)`);
    }
    db.prepare('INSERT INTO memories DEFAULT VALUES').run();
  } finally {
    db.close();
  }
}

test('db-maintenance 生成可校验备份且只清理受管旧备份', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'livingmemory-maintenance-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source.sqlite3');
  const backupRoot = path.join(root, 'backups');
  createFixture(source);

  const results = [];
  for (let i = 0; i < 3; i += 1) {
    results.push(runMaintenance({ dbPath: source, backupRoot, keep: 2, logger: () => {} }));
  }
  for (const result of results.slice(1)) {
    assert.equal(result.quickCheck, 'ok');
    assert.equal(result.counts.memories, 1);
    const db = new DatabaseSync(result.file, { readOnly: true });
    try {
      assert.deepEqual(db.prepare('PRAGMA quick_check').all().map((row) => row.quick_check), ['ok']);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 1);
    } finally {
      db.close();
    }
  }

  const remaining = fs.readdirSync(backupRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('livingmemory-auto-'))
    .map((entry) => entry.name);
  assert.equal(remaining.length, 2);
  assert.ok(remaining.includes(path.basename(results[2].backupDir)));
  assert.ok(remaining.includes(path.basename(results[1].backupDir)));
  assert.ok(!remaining.includes(path.basename(results[0].backupDir)));
  assert.ok(fs.existsSync(source));
});
