import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ensureTemporalMemorySchema, queryTemporalFactsRrf, upsertTemporalFact } from '../src/packs/temporal-memory/index.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const put = (time, dst = 'nightly', extra = {}) => upsertTemporalFact({
    db, src_entity: 'backup', rel_type: 'schedule', dst_entity: dst,
    trust_tier: 'verified', valid_at: time, ...extra,
  });
  const query = (time, extra = {}) => queryTemporalFactsRrf({ db, as_of: time, ...extra }).results;
  return { db, put, query };
}

test('replay preserves the union of duplicate validity intervals up to the next fact', (t) => {
  const { db, put, query } = fixture(t);
  const time = (day) => `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
  const first = put(time(5));
  put(time(10), 'hourly');
  const stored = query(time(5))[0];
  db.prepare('UPDATE p_temporal_edges SET invalid_at = ? WHERE edge_id = ?').run(time(8), stored.edge_id);
  db.prepare(`INSERT INTO p_temporal_edges SELECT ?, project_scope, src_entity, rel_type,
      dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, NULL, created_at, NULL
      FROM p_temporal_edges WHERE edge_id = ?`).run(first.edge_id + '-open', stored.edge_id);
  const replay = put(time(5));
  assert.deepEqual(query(time(9)).map(row => row.dst_entity), ['nightly']);
  assert.deepEqual(query(time(10)).map(row => row.dst_entity), ['hourly']);
  assert.equal(put(time(5)).edge_id, replay.edge_id);
});

test('valid time and transaction time use the same instant across offsets', (t) => {
  const { db, put, query } = fixture(t);
  const inserted = put('2026-12-03T09:30:00+01:00');
  assert.equal(inserted.valid_at, '2026-12-03T08:30:00.000Z');
  assert.equal(put(inserted.valid_at).edge_id, inserted.edge_id);
  assert.equal(query('2026-12-03T08:29:59Z').length, 0);
  assert.equal(query('2026-12-03T00:30:00-08:00')[0].edge_id, inserted.edge_id);
  db.prepare('UPDATE p_temporal_edges SET created_at = ?').run(inserted.valid_at);
  assert.equal(query(inserted.valid_at, { tx_as_of: '2026-12-03T00:29:59-08:00' }).length, 0);
  assert.equal(query(inserted.valid_at, { tx_as_of: '2026-12-03T00:30:00-08:00' }).length, 1);
  assert.throws(() => put('invalid'), /valid_at/);
  assert.throws(() => query('invalid'), /as_of/);
});

test('legacy offset-bearing intervals retain their start and end when split', (t) => {
  const { db, put, query } = fixture(t);
  const first = put('2026-12-03T08:30:00Z');
  db.prepare('UPDATE p_temporal_edges SET valid_at = ?, invalid_at = ? WHERE edge_id = ?')
    .run('2026-12-03T09:30:00+01:00', '2026-12-03T11:30:00+01:00', first.edge_id);
  assert.equal(query('2026-12-03T08:45:00Z')[0].dst_entity, 'nightly');
  assert.equal(query('2026-12-03T10:30:00Z').length, 0);
  put('2026-12-03T09:00:00Z', 'hourly');
  assert.equal(query('2026-12-03T08:45:00Z')[0].dst_entity, 'nightly');
  assert.equal(query('2026-12-03T09:00:00Z')[0].dst_entity, 'hourly');
});

test('trust ranks matching facts and empty searches still browse all facts', (t) => {
  const { put, query } = fixture(t);
  const time = '2026-12-03T08:30:00Z';
  put(time);
  put(time, 'second', { src_entity: 'jobs', trust_tier: 'observed' });
  assert.deepEqual(query(time, { query: 'kumquat' }), []);
  assert.deepEqual(query(time, { query: '!' }), []);
  assert.deepEqual(query(time, { query: 'schedule' }).map(r => r.dst_entity), ['nightly', 'second']);
  assert.equal(query(time).length, 2);
});

test('a partial page must consider later, higher-ranked facts and preserve exact mixed tokens', (t) => {
  const { db, query } = fixture(t);
  ensureTemporalMemorySchema(db);
  const start = '2026-01-01T00:00:00.000Z';
  const end = '2026-06-01T00:00:00.000Z';
  const insert = db.prepare('INSERT INTO p_temporal_edges VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)');
  for (let i = 0; i < 40; i++) {
    const best = i === 39;
    const tokens = best ? 'src/foo-bar 数据 据库' : 'src/foo-barbaz 数据';
    insert.run('f' + i, 'workspace', 'src', 'rel', 'dst', 'fact', tokens,
      best ? 'verified' : 'observed', start, null, start);
  }
  insert.run('other', 'elsewhere', 'src', 'rel', 'dst', 'fact', 'src/foo-bar 数据 据库', 'verified', start, null, start);
  insert.run('expired', 'workspace', 'src', 'rel', 'dst', 'fact', 'src/foo-bar 数据 据库', 'verified', start, end, start);
  const top = query(end, { query: 'src/foo-bar 数据库', limit: 1 });
  assert.deepEqual(top.map(row => [row.edge_id, row.rrf_score]), [['f39', 3.25]]);
  assert.deepEqual(query(end, { query: 'src/foo-ba', limit: 1 }), []);
  db.exec('PRAGMA reverse_unordered_selects=ON');
  for (const tx_as_of of [null, end]) {
    assert.equal(query(end, { query: '数据库', tx_as_of, limit: 1 })[0].edge_id, 'f39');
    // Fractional limits follow Array.slice's truncation of the end index.
    assert.equal(query(end, { query: '数据', tx_as_of, limit: 2.5 }).length, 2);
  }
});

test('the same search observes clock movement, legacy writes, rollback and replacement schema', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'temporal-rank-'));
  const file = path.join(root, 'facts.db');
  const db = new DatabaseSync(file);
  const writer = new DatabaseSync(file);
  t.after(() => {
    writer.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  ensureTemporalMemorySchema(db);
  const before = '2026-01-01T00:00:00.000Z';
  const after = '2026-02-01T00:00:00.000Z';
  const insert = "INSERT INTO p_temporal_edges VALUES (?, 'workspace', 's', 'r', 'd', 'fact', 'marker', 'verified', ?, ?, ?, NULL)";
  writer.prepare(insert).run('jan', before, after, before);
  writer.prepare(insert).run('feb', after, null, before);
  const ids = (query = 'marker') => queryTemporalFactsRrf({ db, query, limit: 1 }).results.map(row => row.edge_id);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(before) });
  assert.deepEqual(ids(), ['jan']);
  t.mock.timers.setTime(Date.parse(after));
  assert.deepEqual(ids(), ['feb']);
  t.mock.timers.setTime(Date.parse(before));
  assert.deepEqual(ids(''), ['jan']);

  db.exec("BEGIN; UPDATE p_temporal_edges SET cjk_tokens='changed' WHERE edge_id='jan'");
  assert.deepEqual(ids(), []);
  db.exec('ROLLBACK');
  assert.deepEqual(ids(), ['jan']);
  writer.exec("UPDATE p_temporal_edges SET valid_at='2025-12-31T19:00:00-05:00', cjk_tokens='legacy' WHERE edge_id='jan'");
  assert.deepEqual(ids('legacy'), ['jan']);
  assert.deepEqual(ids(), []);

  writer.exec('DROP TABLE p_temporal_edges');
  assert.deepEqual(ids('legacy'), []);
  writer.prepare(insert).run('replacement', before, null, before);
  assert.deepEqual(ids(), ['replacement']);
  writer.exec('ALTER TABLE p_temporal_edges ADD COLUMN rrf_score REAL NOT NULL DEFAULT 0');
  assert.deepEqual(ids(), ['replacement']);
  writer.exec('UPDATE p_temporal_edges SET rrf_score=1');
  assert.deepEqual(ids(), ['replacement']);
  assert.deepEqual(ids('nonmatch'), []);
});

test('SQL and fallback choose the same tied current facts after ANALYZE', (t) => {
  const { db, query } = fixture(t);
  ensureTemporalMemorySchema(db);
  const insert = db.prepare("INSERT INTO p_temporal_edges VALUES (?, 'workspace', 's', 'r', 'd', 'fact', 'test', 'verified', ?, NULL, ?, NULL)");
  for (const [id, day] of [['B', '02'], ['A', '01']]) {
    const date = '2026-01-' + day + 'T00:00:00.000Z';
    insert.run(id, date, date);
  }
  db.exec('ANALYZE');
  const manyTerms = ['test', ...Array.from({ length: 64 }, (_, i) => 'absent' + i)].join(' ');
  for (const search of ['test', manyTerms]) {
    assert.equal(query('2026-02-01', { query: search, limit: 1 })[0].edge_id, 'A');
  }
});

test('rank ties use the same key for transaction visibility and fractional slicing', t => {
  const { db, query } = fixture(t);
  ensureTemporalMemorySchema(db);
  const insert = db.prepare("INSERT INTO p_temporal_edges VALUES (?, 'workspace', 's', 'r', 'd', 'fact', 'test', 'verified', ?, NULL, ?, NULL)");
  for (const [id, day] of [['B', '02'], ['A', '01'], ['Z', '01']]) {
    const dt = '2026-01-' + day + 'T00:00:00.000Z';
    insert.run(id, dt, dt);
  }
  db.exec('ANALYZE; PRAGMA reverse_unordered_selects=ON');
  for (const offset of [false, true]) {
    if (offset) db.exec("UPDATE p_temporal_edges SET valid_at='2026-01-01T01:00:00+01:00' WHERE edge_id='A'");
    for (const tx_as_of of [null, '2026-02-01']) {
      for (const limit of [1, 1.5, 2, -1]) {
        const rows = query('2026-02-01', { query: 'test', tx_as_of, limit });
        assert.deepEqual(rows.map(row => row.edge_id), ['A', 'Z', 'B'].slice(0, limit));
        assert.ok(rows.every(row => !Object.hasOwn(row, 'rowid')));
      }
    }
    const earlier = query('2026-02-01', { query: 'test', tx_as_of: '2026-01-01', limit: 5 });
    assert.deepEqual(earlier.map(row => row.edge_id), ['A', 'Z']);
  }
});

function createRankingFixture(t, transform) {
  const { db, query } = fixture(t);
  ensureTemporalMemorySchema(db);
  const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE name='p_temporal_edges'").get();
  db.exec('DROP TABLE p_temporal_edges');
  db.exec(transform(sql));
  const insert = db.prepare(`INSERT INTO p_temporal_edges
    (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, created_at)
    VALUES (?, 'workspace', 's', 'r', 'd', 'fact', ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
  for (const [id, words, tier] of [['B', 'test', 'observed'], ['A', 'test', 'observed'],
    ['C', 'test', 'VERIFIED'], ['D', 'other', 'verified']]) {
    insert.run(id, words, tier);
  }
  return { db, read: (text, limit, tx_as_of = null) =>
    query('2026-06-01', { query: text, limit, tx_as_of }).map(row => [row.edge_id, row.rrf_score]) };
}

test('an unshadowed prefix and full SQL scorer both ignore NOCASE trust collation', t => {
  const { read } = createRankingFixture(t, sql => sql.replace('trust_tier TEXT', 'trust_tier TEXT COLLATE NOCASE'));
  assert.deepEqual(read('test', 1), [['B', 1.1]]);
  assert.deepEqual(read('test', 33), [['B', 1.1], ['A', 1.1], ['C', 1]]);
});

for (const layout of ['shadowed rowid', 'without rowid']) {
  test('ranked searches use the physical primary key on a table with ' + layout, t => {
    const { db, read } = createRankingFixture(t, sql => layout === 'without rowid'
      ? sql + ', WITHOUT ROWID'
      : sql.replace('edge_id TEXT PRIMARY KEY,', 'edge_id TEXT PRIMARY KEY, rowid INTEGER DEFAULT 0,'));
    db.exec('ALTER TABLE p_temporal_edges ADD COLUMN rrf_score REAL DEFAULT 0');
    db.exec("UPDATE p_temporal_edges SET rrf_score=2 WHERE edge_id != 'A'");
    if (layout === 'shadowed rowid') db.exec('CREATE INDEX custom_sort ON p_temporal_edges(valid_at, rowid, edge_id DESC)');
    db.exec('ANALYZE; PRAGMA reverse_unordered_selects=ON');
    const many = ['test', ...Array.from({ length: 64 }, (_, i) => 'absent' + i)].join(' ');
    for (const text of ['test', many]) {
      for (const tx of [null, '2026-06-01']) {
        for (const limit of [1, 1.5, 33]) {
          assert.deepEqual(read(text, limit, tx), [['A', 1.1], ['B', 1.1], ['C', 1]].slice(0, limit));
        }
      }
    }
    assert.deepEqual(read('missing', 33), []);
    assert.deepEqual(read('other', 1), [['D', 1.25]]);
  });
}
