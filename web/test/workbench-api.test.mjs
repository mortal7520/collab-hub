import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createServer } from 'vite';

test('workbench requests distinguish malformed replies, HTTP errors, and empty successful responses', async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { apiGet, apiPost, apiPut } = await vite.ssrLoadModule('/src/lib/api.ts');
  let reply, count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    return reply.clone();
  });

  for (const request of [apiGet, apiPost, apiPut]) {
    for (const body of ['', '<html>Workbench</html>', '{"partial":']) {
      reply = new Response(body, { status: 200 });
      const before = count;
      await assert.rejects(request('/api/test'), /Invalid JSON response \(HTTP 200\)/);
      assert.equal(count, before + 1);
    }
    reply = Response.json({ id: 51 });
    assert.deepEqual(await request('/api/test'), { id: 51 });
    reply = Response.json({ error: 'task is busy' }, { status: 409 });
    await assert.rejects(request('/api/test'), /task is busy/);
    reply = new Response('<html>Service unavailable</html>', { status: 503 });
    await assert.rejects(request('/api/test'), /HTTP 503/);
    for (const status of [204, 205]) {
      reply = new Response(null, { status });
      assert.deepEqual(await request('/api/test'), {});
    }
  }
});
