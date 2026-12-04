import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { createDashboardServer } from '../src/dashboard.mjs';
import { openHubDb } from '../src/db.mjs';

async function replay(db) {
  const server = createDashboardServer(db);
  let req;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return await new Promise((resolve, reject) => {
      const received = [];
      let buffer = '';
      req = http.get({
        host: '127.0.0.1', port: server.address().port, path: '/api/events/stream',
        headers: { 'Last-Event-ID': 'e0-l0' },
      }, res => {
        res.setEncoding('utf8');
        res.on('error', reject);
        res.on('data', chunk => {
          buffer += chunk;
          let end;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const parts = buffer.slice(0, end).split('\n');
            buffer = buffer.slice(end + 2);
            const data = parts.find(line => line.startsWith('data: '));
            if (!data) continue;
            received.push({ cursor: parts.find(line => line.startsWith('id: '))?.slice(4), ...JSON.parse(data.slice(6)) });
            if (received.at(-1).type === 'hello') return resolve(received);
          }
        });
      });
      req.setTimeout(5000, () => req.destroy(new Error('SSE replay timed out')));
      req.on('error', reject);
    });
  } finally {
    req?.destroy();
    await server.shutdown();
  }
}

test('SSE replay respects one row cap across events and logs with sparse IDs', async () => {
  const db = openHubDb(':memory:');
  const event = db.prepare("INSERT INTO events (id,event_type,actor,created_at) VALUES (?, 'fixture.event', 'tester', '2026-01-01')");
  const log = db.prepare("INSERT INTO task_logs (id,task_id,stream,text,created_at) VALUES (?, 't1', 'stdout', 'log', '2026-01-01')");
  db.exec('BEGIN');
  for (let i = 1; i <= 1385; i++) event.run(3 * i);
  for (let i = 1; i <= 1030; i++) log.run(5 * i);
  db.exec('COMMIT');

  try {
    const frames = await replay(db);
    const eventFrames = frames.filter(f => f.type === 'fixture.event');
    const logFrames = frames.filter(f => f.type === 'task.log');
    assert.equal(eventFrames.length, 1385);
    assert.equal(logFrames.length, 615);
    assert.equal(logFrames.at(-1).cursor, 'e4155-l3075');
    assert.deepEqual(frames.slice(-2).map(f => [f.type, f.cursor]), [['sync.reset', 'e4155-l5150'], ['hello', 'e4155-l5150']]);
    assert.equal(frames.at(-2).reason, 'replay_cap_exceeded');
  } finally {
    db.close();
  }
});

test('SSE replay flushes staged frames and requests a reset when a range read fails', async () => {
  const db = openHubDb(':memory:');
  try {
    db.exec("INSERT INTO events (event_type,actor,created_at) VALUES ('fixture.event', 'tester', '2026-01-01')");
    db.exec("INSERT INTO task_logs (task_id,stream,text,created_at) VALUES ('t1', 'stdout', 'log', '2026-01-01')");
    const original = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (sql.includes('FROM task_logs WHERE id > ? AND id <= ?')) throw new Error('fixture log read failure');
      return original(sql);
    };
    const frames = (await replay(db)).filter(f => f.type !== 'connected');
    assert.deepEqual(frames.map(f => [f.type, f.cursor]), [
      ['fixture.event', 'e1-l0'], ['sync.reset', 'e1-l1'], ['hello', 'e1-l1'],
    ]);
    assert.equal(frames[1].reason, 'replay_read_error');
  } finally {
    db.close();
  }
});
