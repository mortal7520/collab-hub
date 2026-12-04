import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { queryTemporalFactsRrf, upsertTemporalFact } from '../src/packs/temporal-memory/index.mjs';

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
