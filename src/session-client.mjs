const queryActions = new Set(['providers', 'list', 'get']);
const dispatchActions = new Set(['create', 'resume']);
const returnActions = new Set(['returns','attach-return','receive-return']);
const aliases = new Map([['capabilities','providers'], ['continue','resume'], ['status','get']]);

const desktop = {
  codex: { create: 'create_thread', list: 'list_threads', get: 'read_thread', resume: 'send_message_to_thread' },
  agy: { create: null, manual_create: 'Ctrl+N in Antigravity Desktop', list: 'list_antigravity_conversations', get: 'list_antigravity_conversations', resume: 'send_to_antigravity_conversation' },
  claude: { create: null, list: 'list_claude_sessions', get: 'list_claude_sessions', resume: 'send_to_claude_session' },
};

const trackedTaskFields = [
  'task_id', 'batch_id', 'parent_task_id', 'depends_on', 'reserve_paths', 'worktree_path', 'branch_name',
  'mail_message_id', 'mission_id', 'intent_id', 'allow_lease_conflict', 'auto_fallback',
  'auto_inject_context', 'inject_graph_context', 'inject_guardrails', 'wait_sec', 'title', 'role',
  'worktree', 'base_ref', 'async',
];

export function hasTrackedTaskFields(args) {
  return trackedTaskFields.some(key => args[key] !== undefined);
}

export function isIndependentHandoff(args) {
  return args.session_action === 'handoff'
    || (args.session_action === undefined && args.surface === 'auto' && args.request_id !== undefined
      && !hasTrackedTaskFields(args));
}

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

export async function runSessionClient(db, input, access = 'cli', deps = {}) {
  if (returnActions.has(input.action)) {
    const { runSessionReturns } = await import('./session-returns.mjs');
    return runSessionReturns(db,input,access,deps.cli);
  }
  if (input.action === 'routes' || input.action === 'handoff') {
    const { listHandoffRoutes, routeHandoff } = await import('./handoff-routing.mjs');
    if (input.action === 'routes') return listHandoffRoutes(db);
    if (access === 'query') throw Object.assign(new Error('Handoff requires a dispatch entry point'), { code: 'INVALID_SESSION_ACTION' });
    const result = await routeHandoff(db, input, access, { ...deps.handoff, cli:deps.cli });
    if (result.code === 'NATIVE_HOST_REQUIRED' && Object.hasOwn(desktop, result.provider)) {
      return { ...result, native_actions: desktop[result.provider] };
    }
    if (result.ok && result.surface==='cli' && input.return_to && result.session?.task_id) {
      const { runSessionReturns } = await import('./session-returns.mjs');
      const target={...input.return_to,task_id:result.session.task_id};
      let report;
      try {
        const status=await runSessionReturns(db,{...target,action:'returns'},access,deps.cli);
        report=status.returns[0];
        if (access==='cli' && status.origin.intent==='review' && report?.state==='ready') {
          const received=await runSessionReturns(db,{...target,action:'receive-return'},access,deps.cli);
          return {...result,return:received.return};
        }
      } catch(error) {
        return {...result,return:{task_id:target.task_id,...report,
          ...(error.session ? {state:error.session.state,delivery_task_id:error.session.task_id} : {}),
          delivery_error_code:error.code ?? 'SESSION_RETURN_FAILED',
          ...(error.approval ? {approval_id:error.approval.approval_id} : {})}};
      }
      return {...result,return:report};
    }
    return result;
  }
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
  return runCliSession(db, { ...turn, action }, { ...deps.cli, operator: access === 'cli', requireApproval: access === 'dispatch' && dispatchActions.has(action) });
}
