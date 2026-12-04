import { resolveToolAuthor, resolveToolOperator } from './mcp-tool-policy.mjs';
import { WORKSPACE_ROOT } from './config.mjs';
import { deleteArtifact, getArtifact, listArtifacts, pruneExpiredArtifacts, putArtifact } from './artifacts.mjs';
import { createConsensusRound, listConsensusRounds, recordConsensusVote, syncConsensusVotesFromTasks, synthesizeConsensus } from './consensus.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';
import { dispatchWorktreeRework } from './merge-queue.mjs';
import { mergeQueueOps, worktreeCommentOps } from './worktree-ops.mjs';
import { roomOps } from './room-ops.mjs';
import * as v6Core from './collab-v6.mjs';

export const teamworkTools = {
  collab_worktree_comments(db, args, opts) {
    if (args.action === 'list') return worktreeCommentOps.list(db, args.task_id);
    if (args.action === 'add') return worktreeCommentOps.add(db, args, { author: resolveToolAuthor(opts, args.author, 'reviewer') });
    if (args.action === 'resolve') return worktreeCommentOps.resolve(db, args);
    if (args.action === 'dispatch_rework') return dispatchWorktreeRework(db, { taskId: args.task_id, member: args.member || null, extraNote: args.extra_note || '' });
    throw new Error(`Unsupported collab_worktree_comments action: ${args.action}`);
  },
  collab_merge_queue(db, args) {
    if (args.action === 'list') return mergeQueueOps.list(db, args);
    if (args.action === 'enqueue') return mergeQueueOps.enqueue(db, args);
    if (args.action === 'remove') return mergeQueueOps.remove(db, args);
    if (args.action === 'validate') return mergeQueueOps.validate(db, args);
    if (args.action === 'process') return mergeQueueOps.process(db, args);
    throw new Error(`Unsupported collab_merge_queue action: ${args.action}`);
  },
  collab_room(db, args) {
    return roomOps.dispatch(db, args.action, args);
  },
  collab_handoff_pack(db, args) {
    return buildHandoffPack(db, {
      projectDir: args.project_dir || WORKSPACE_ROOT,
      roomId: args.room_id || null,
      targetMember: args.target_member || null,
      saveArtifact: Boolean(args.save_artifact),
      format: args.format || 'markdown',
      compress: Boolean(args.compress),
      maxBytes: args.max_bytes ?? 24000,
    });
  },
  collab_consensus(db, args, opts) {
    const act = args.action;
    const trustedOperator = resolveToolOperator(opts, args);
    if (
      (act === 'arena_falsify' || (act === 'arena_list' && Boolean(args.reveal_blind)))
      && opts?.fromMcpProtocol === true
      && opts?.allowOperatorMutations !== true
    ) {
      throw Object.assign(
        new Error(`OPERATOR_AUTHORITY_REQUIRED: collab_consensus.${act} requires explicit operator authority and cannot be self-authorized by an AI MCP client session (use the HTTP dashboard/CLI or start MCP with --allow-operator-mutations / COLLAB_HUB_MCP_OPERATOR=1).`),
        { code: 'OPERATOR_AUTHORITY_REQUIRED' },
      );
    }
    if (act === 'arena_create') return { arena: v6Core.createArenaRun(db, args) };
    if (act === 'arena_candidate') return v6Core.submitBlindCandidate(db, args);
    if (act === 'arena_verify') return v6Core.verifyTruthLadder(db, args);
    if (act === 'arena_review_round') return v6Core.recordReviewRound(db, args);
    if (act === 'arena_falsify') return v6Core.falsifyArenaConsensus(db, { ...args, actor: trustedOperator });
    if (act === 'arena_list') return { runs: v6Core.listArenaRuns(db, { status: args.status || null, limit: args.limit ?? 30, revealBlind: Boolean(args.reveal_blind) }) };
    if (act === 'list') return { rounds: listConsensusRounds(db, { roomId: args.room_id || null, limit: args.limit ?? 20 }) };
    if (act === 'create') {
      if (args.auto_dispatch !== undefined && typeof args.auto_dispatch !== 'boolean') {
        throw new Error('auto_dispatch must be a strict boolean');
      }
      return createConsensusRound(db, {
        roundId: args.round_id || null,
        roomId: args.room_id || null,
        topic: args.topic,
        members: args.members,
        projectDir: args.project_dir || WORKSPACE_ROOT,
        autoDispatch: args.auto_dispatch === true,
      });
    }
    if (act === 'vote') {
      return {
        round: recordConsensusVote(db, {
          roundId: args.round_id,
          member: args.member,
          stance: args.stance,
          confidence: args.confidence ?? 0.85,
          rationale: args.rationale || '',
          blockers: args.blockers || [],
        }),
      };
    }
    if (act === 'sync') {
      return syncConsensusVotesFromTasks(db, args.round_id, {
        poll: Boolean(args.wait_sec !== undefined),
        waitSec: args.wait_sec ?? 0,
        autoSynthesize: Boolean(args.auto_synthesize),
      });
    }
    if (act === 'synthesize') return { round: synthesizeConsensus(db, args.round_id) };
    throw new Error(`Unsupported collab_consensus action: ${act}`);
  },
  collab_artifacts(db, args, opts) {
    const act = args.action;
    if (act === 'list') return { artifacts: listArtifacts(db, { roomId: args.room_id || null, project: args.project || null, limit: args.limit ?? 30 }) };
    if (act === 'get') {
      const artifact = getArtifact(db, args.artifact_id);
      if (!artifact) throw new Error(`Artifact not found or expired: ${args.artifact_id}`);
      return { artifact };
    }
    if (act === 'put') {
      return {
        artifact: putArtifact(db, {
          artifactId: args.artifact_id || null,
          roomId: args.room_id || null,
          project: args.project || null,
          name: args.name,
          content: args.content,
          mimeType: args.mime_type || 'text/markdown',
          author: resolveToolAuthor(opts, args.author, 'collab-hub'),
          tags: args.tags || [],
          ttlHours: args.ttl_hours ?? 72,
        }),
      };
    }
    if (act === 'delete') return deleteArtifact(db, args.artifact_id);
    if (act === 'prune') return pruneExpiredArtifacts(db);
    throw new Error(`Unsupported collab_artifacts action: ${act}`);
  },
};
