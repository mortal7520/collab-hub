import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyPromptIntent, runHostHook } from '../surface/hooks.mjs';

async function submit(prompt, enabled = '1') {
  const result = await runHostHook('UserPromptSubmit', {
    client: 'claude', stdinText: JSON.stringify({ prompt }),
    env: { COLLAB_HUB_AUTO_ROUTE: enabled }, cfg: {},
  });
  assert.equal(result.ok, true);
  return result.output;
}

test('negations and examples suppress the entire route, including fallback intents', async () => {
  for (const prompt of [
    '不要派给 Claude', '先别让 agy 动工，只看一下', 'Please do not delegate to claude',
    '我只是问为什么要让 agy 做', '参考这个案例，不要并行修改', '例如“交给 jules 改代码”',
    'do not run with codex', '先不动工，审查下原方案', '不要交给 Jules 或让 agy 做代码审查',
    "Don't delegate to Claude for a second opinion", 'For example, assign to muse',
    'Why run with codex?', '不要只读审查代码',
  ]) {
    assert.deepEqual(classifyPromptIntent(prompt), {
      matched: false, kind: null, directive: '', target_member: null,
    }, prompt);
    assert.equal(await submit(prompt), '', prompt);
  }
});

test('host injects advisory guidance only for enabled, matched prompts', async () => {
  assert.equal(await submit('解释一下 SQLite WAL 模式'), '');
  assert.equal(await submit('让 agy 修改配置', '0'), '');
  for (const [prompt, member, detail] of [
    ['让 agy 修改配置', 'agy', /member="agy".*pinned/i],
    ['并行修改 core 和 surface', 'auto', /disjoint.*file_sets.*worktrees.*leases/i],
    ['delegate to dots', 'dots', /dry_run.*GitHub issue.*never publishes/],
  ]) {
    const hit = classifyPromptIntent(prompt);
    assert.equal(hit.target_member, member);
    const { hookSpecificOutput } = JSON.parse(await submit(prompt));
    assert.equal(hookSpecificOutput.additionalContext, hit.directive);
    assert.match(hit.directive, detail);
    assert.match(hit.directive, /collab_run.*one owner.*ongoing.*collab_poll.*wait_ms.*since.*supported.*full reads/i);
    assertAdvisory(hit.directive);
  }
});

function assertAdvisory(hint) {
  assert.match(hint, /no authorization/i);
  assert.doesNotMatch(hint, /execute\s*=\s*true|--execute/i);
}

test('review and deliberation retain read-only options without authorizing execution', async () => {
  for (const client of ['claude', 'codex']) {
    const review = classifyPromptIntent('请只读审查代码', client);
    assert.equal(review.kind, 'review');
    assert.match(review.directive, /collab_review.*cross-family blind review/i);
    assertAdvisory(review.directive);
  }
  assertAdvisory(classifyPromptIntent('多模型讨论架构').directive);
  const truncated = await runHostHook('prompt-route', {
    stdinText: '{"prompt":"请用跨模型盲审 review 一下改动 ' + 'x'.repeat(200), env: {}, cfg: {},
  });
  assertAdvisory(JSON.parse(truncated.output).hookSpecificOutput.additionalContext);
});
