import { deleteArtifact, getArtifact, listArtifacts, putArtifact } from './artifacts.mjs';
import { deleteBudgetPolicy, evaluateBudget, listBudgetPolicies, setBudgetPolicy } from './budget.mjs';
import { createConsensusRound, listConsensusRounds, recordConsensusVote, syncConsensusVotesFromTasks, synthesizeConsensus } from './consensus.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';

export const coordinationRoutes = {
  "GET /api/artifacts": function getArtifacts({ db, url, res, sendJson }) {
    const id = url.searchParams.get('id');
    if (id) {
      const artifact = getArtifact(db, id);
      if (!artifact) { sendJson(res, 404, { error: 'Artifact not found or expired' }); return true; }
      sendJson(res, 200, { artifact });
      return true;
    }
    sendJson(res, 200, {
      artifacts: listArtifacts(db, {
        roomId: url.searchParams.get('room_id') || null,
        project: url.searchParams.get('project') || null,
        limit: Number(url.searchParams.get('limit')) || 30,
      }),
    });
    return true;
  },

  "POST /api/artifacts/put": async function postArtifactsPut({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req, 320 * 1024);
    try {
      sendJson(res, 200, {
        artifact: putArtifact(db, {
          artifactId: parsed.artifact_id || null,
          roomId: parsed.room_id || null,
          project: parsed.project || null,
          name: parsed.name,
          content: parsed.content,
          mimeType: parsed.mime_type || 'text/markdown',
          author: parsed.author || 'cockpit',
          tags: parsed.tags || [],
          ttlHours: parsed.ttl_hours ?? 72,
        }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  },

  "POST /api/artifacts/delete": function postArtifactsDelete({ db, postJson }) {
    return postJson(parsed => deleteArtifact(db, parsed.artifact_id || parsed.id), 404);
  },

  "POST /api/handoff-pack": function postHandoffPack({ db, dispatchDeps, postJson }) {
    return postJson(parsed => buildHandoffPack(db, {
      projectDir: parsed.project_dir || undefined,
      roomId: parsed.room_id || null,
      targetMember: parsed.target_member || null,
      saveArtifact: Boolean(parsed.save_artifact),
      maxBytes: parsed.max_bytes ?? 24000,
      workspaceRoot: dispatchDeps.workspaceRoot,
      extraRoots: dispatchDeps.extraRoots,
    }));
  },

  "GET /api/consensus": function getConsensus({ db, url, res, sendJson }) {
    sendJson(res, 200, {
      rounds: listConsensusRounds(db, {
        roomId: url.searchParams.get('room_id') || null,
        limit: Number(url.searchParams.get('limit')) || 20,
      }),
    });
    return true;
  },

  "POST /api/consensus/create": async function postConsensusCreate({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    if (parsed.auto_dispatch !== undefined && typeof parsed.auto_dispatch !== 'boolean') {
      sendJson(res, 400, { error: 'auto_dispatch must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, await createConsensusRound(db, {
        roundId: parsed.round_id || null,
        roomId: parsed.room_id || null,
        topic: parsed.topic,
        members: parsed.members,
        projectDir: parsed.project_dir || undefined,
        autoDispatch: parsed.auto_dispatch === true,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  },

  "POST /api/consensus/vote": function postConsensusVote({ db, postJson }) {
    return postJson(parsed => ({
      round: recordConsensusVote(db, {
        roundId: parsed.round_id,
        member: parsed.member,
        stance: parsed.stance,
        confidence: parsed.confidence ?? 0.85,
        rationale: parsed.rationale || '',
        blockers: parsed.blockers || [],
      }),
    }));
  },

  "POST /api/consensus/sync": function postConsensusSync({ db, postJson }) {
    return postJson(parsed => syncConsensusVotesFromTasks(db, parsed.round_id, {
      poll: Boolean(parsed.poll),
      waitSec: parsed.wait_sec ?? 0,
      autoSynthesize: Boolean(parsed.auto_synthesize),
    }));
  },

  "POST /api/consensus/synthesize": function postConsensusSynthesize({ db, postJson }) {
    return postJson(parsed => ({ round: synthesizeConsensus(db, parsed.round_id) }), 404);
  },

  "GET /api/budget": function getBudget({ db, url, res, sendJson }) {
    sendJson(res, 200, {
      policies: listBudgetPolicies(db),
      evaluation: evaluateBudget(db, {
        member: url.searchParams.get('member') || null,
        projectDir: url.searchParams.get('project_dir') || null,
      }),
    });
    return true;
  },

  "POST /api/budget/policy": function postBudgetPolicy({ db, postJson }) {
    return postJson(parsed => ({
      policy: setBudgetPolicy(db, {
        policyId: parsed.policy_id || null,
        scopeType: parsed.scope_type || 'agent',
        scopeId: parsed.scope_id || '*',
        dailyTokenLimit: parsed.daily_token_limit ?? null,
        dailyCallLimit: parsed.daily_call_limit ?? null,
        softWarnPct: parsed.soft_warn_pct ?? 80,
        onExceed: parsed.on_exceed || 'warn',
        enabled: parsed.enabled !== false,
      }),
    }));
  },

  "POST /api/budget/delete": function postBudgetDelete({ db, postJson }) {
    return postJson(parsed => deleteBudgetPolicy(db, parsed.policy_id || parsed.id), 404);
  },
};
