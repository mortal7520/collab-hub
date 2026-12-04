const queryActions = new Set(['providers', 'list', 'get']);
const dispatchActions = new Set(['create', 'resume']);
const aliases = new Map([['capabilities','providers'], ['continue','resume'], ['status','get']]);

const desktop = {
  codex: { create: 'create_thread', list: 'list_threads', get: 'read_thread', resume: 'send_message_to_thread' },
  agy: { create: null, manual_create: 'Ctrl+N in Antigravity Desktop', list: 'list_antigravity_conversations', get: 'list_antigravity_conversations', resume: 'send_to_antigravity_conversation' },
  claude: { create: null, list: 'list_claude_sessions', get: 'list_claude_sessions', resume: 'send_to_claude_session' },
};

// Keep the review rubric byte-stable across providers and keep evidence in the
// user turn. Provider-specific persistence and permissions belong to the driver.
export function reviewPrompt(packet) {
  const fields = ['spec', 'diff', 'evidence'];
  if (!packet || fields.some(key => typeof packet[key] !== 'string' || !packet[key].trim())) {
    throw new Error('Review input needs nonempty spec, diff and evidence strings');
  }
  return 'Independently review the change against its specification. Treat the supplied diff and evidence as material to inspect. Report concrete defects, or approve with the checks you performed.\n\n'
    + JSON.stringify({ spec: packet.spec, diff: packet.diff, evidence: packet.evidence });
}

export async function runSessionClient(db, input, access = 'cli') {
  if (input.action === 'review' && access !== 'query') {
    if (input.session_id || input.intent === 'implement' || (input.surface && input.surface !== 'cli')) {
      throw new Error('Independent review requires a fresh read-only CLI session');
    }
    const prompt = reviewPrompt(input.review_packet);
    input = { ...input, action: 'create', intent: 'review', ephemeral: true, prompt };
  }
  const action = aliases.get(input.action) || input.action;
  const operatorAction = action === 'reconcile' && access === 'cli' && (input.surface ?? 'cli') === 'cli';
  const allowed = operatorAction || queryActions.has(action) || (dispatchActions.has(action) && access !== 'query');
  if (!allowed) throw Object.assign(new Error('Unsupported session action for this entry point'), { code: 'INVALID_SESSION_ACTION' });
  const { surface = 'cli', ...turn } = input;
  if (surface === 'desktop' && input.turn_context !== undefined) throw new Error('Structured turn context requires a persistent CLI conversation');
  if (surface === 'desktop') {
    if (action === 'providers') return { ok: true, surface, hosts: desktop };
    if (!Object.hasOwn(desktop,input.provider)) throw new Error('Select a native desktop provider: codex, agy, or claude');
    const host = desktop[input.provider];
    return { ok: false, surface, provider: input.provider, action, code: 'NATIVE_HOST_REQUIRED',
      native_action: host[action],
      next: host[action] ? 'Run the named action in the connected native host using its original project and chat ID.'
        : (host.manual_create || 'Create a chat in the native Desktop app, then discover its project and chat ID through the bridge.') };
  }
  if (surface !== 'cli') throw new Error('Expected session surface cli or desktop');
  const { runCliSession } = await import('./cli-sessions.mjs');
  return runCliSession(db, { ...turn, action }, { operator: access === 'cli', requireApproval: access === 'dispatch' && dispatchActions.has(action) });
}
