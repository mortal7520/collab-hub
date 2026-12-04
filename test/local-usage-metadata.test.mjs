import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { scanLocalAgentUsage } from '../src/live-usage.mjs';

test('local usage scan keeps escaped metadata keys and skips malformed records', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-usage-metadata-'));
  try {
    const codex = path.join(home, '.codex', 'sessions');
    const claude = path.join(home, '.claude', 'projects');
    fs.mkdirSync(codex, { recursive: true });
    fs.mkdirSync(claude, { recursive: true });
    const timestamp = new Date().toISOString();
    const escapedModel = JSON.stringify({ timestamp, model: 'gpt-escaped' }).replace('"model"', '"\\u006dodel"');
    const escapedUsage = JSON.stringify({ timestamp, usage: { total_tokens: 12, input_tokens: 8, output_tokens: 4 } })
      .replace('"usage"', '"\\u0075sage"');
    const badNumeric = JSON.stringify({ timestamp, usage: { input_tokens: { toString: null } } });
    fs.writeFileSync(path.join(codex, 'example.jsonl'), [badNumeric, escapedModel, escapedUsage].join('\n'));
    fs.writeFileSync(path.join(claude, 'example.jsonl'), [
      badNumeric, JSON.stringify({ timestamp, usage: { input_tokens: 20, cache_read_input_tokens: 10 } }),
    ].join('\n'));
    const { buckets } = scanLocalAgentUsage({ homedir: home, cacheTtlMs: 0 });
    assert.deepEqual(buckets.map(b => [b.agent_id, b.last_model, b.total_7d_tokens]), [
      ['claude-code', 'claude-sonnet-4', 30], ['codex', 'gpt-escaped', 12],
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
