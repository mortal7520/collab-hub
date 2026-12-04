/**
 * CollabHub v2.2 — Cross-Agent Context Handoff Pack (`buildHandoffPack`)
 *
 * One-call sanitized snapshot bundling Git state, recent tasks, active room claims/logs,
 * relevant memory notes, and active incident guardrails so ANY heterogeneous agent
 * (`AGY` / `Codex` / `Claude` / `DSH` / `Muse` / custom CLI) can resume cleanly in 1 step.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { listApprovalRequests } from './approval-gates.mjs';
import { putArtifact, redactArtifactSecrets } from './artifacts.mjs';
import { WORKSPACE_ROOT, WORKTREE_DIR, resolveProjectDir } from './config.mjs';
import { compressContextPayload } from './context-compressor.mjs';
import { parseTaskRow } from './db.mjs';
import { computeAssetCoverage, distillGraphContext } from './dual-graph.mjs';
import { listMemoryNotes } from './memory.mjs';
import { listIncidentLessons } from './self-improve.mjs';
import { encodeToon, estimateToonSavings } from './toon.mjs';
import { findRoomForProjectDir, getRoomStatus } from './workspace-room.mjs';

function safeGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function normalizeMatchDir(p) {
  const s = String(p || '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function truncateUtf8Bytes(text, maxBytes) {
  const s = String(text ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const buf = Buffer.from(s, 'utf8');
  let end = Math.min(buf.length, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

export function buildHandoffPack(db, {
  projectDir = WORKSPACE_ROOT,
  roomId = null,
  targetMember = null,
  saveArtifact = false,
  format = 'markdown',
  compress = false,
  maxBytes = 24000,
  workspaceRoot = WORKSPACE_ROOT,
  extraRoots = [WORKTREE_DIR],
} = {}) {
  let dir = workspaceRoot || WORKSPACE_ROOT;
  if (projectDir && String(projectDir).trim()) {
    dir = resolveProjectDir(projectDir, {
      workspaceRoot: workspaceRoot || WORKSPACE_ROOT,
      extraRoots: Array.isArray(extraRoots) ? extraRoots : [WORKTREE_DIR],
    }).windows;
  }
  const hasDir = Boolean(dir && fs.existsSync(dir));
  const isGitRepo = hasDir && safeGit(dir, ['rev-parse', '--is-inside-work-tree']) === 'true';
  const gitBranch = isGitRepo ? safeGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']) : '';
  const gitStatus = isGitRepo ? safeGit(dir, ['status', '--short']).split(/\r?\n/).filter(Boolean).slice(0, 25) : [];
  const gitDiffStat = isGitRepo ? safeGit(dir, ['diff', '--stat']) : '';

  const recentTasks = db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 8').all().map((r) => {
    const t = parseTaskRow(r);
    return {
      task_id: t.task_id,
      member: t.member,
      state: t.state,
      title: t.title,
      error_code: t.error_code,
      updated_at: t.updated_at,
    };
  });

  const projectName = dir ? path.basename(dir) : null;
  const openComments = db.prepare("SELECT task_id, file_path, line_no, author, body FROM worktree_comments WHERE status = 'open' ORDER BY id DESC LIMIT 10").all();
  const memories = listMemoryNotes(db, { project: projectName, limit: 5, flushPending: Boolean(saveArtifact) });
  const lessons = listIncidentLessons(db, { member: targetMember || null, activeOnly: true }).slice(0, 8);
  let graphCov = null;
  let graphDigest = '';
  let pendingApprovals = { approvals: [], counts: { pending: 0 } };
  try {
    graphCov = computeAssetCoverage(db, { project: projectName });
    if (graphCov.total_assets > 0 || db.prepare('SELECT 1 FROM exploration_nodes LIMIT 1').get()) {
      graphDigest = distillGraphContext(db, { project: projectName, maxChars: 1400 });
    }
    const normTarget = normalizeMatchDir(dir);
    const normName = normalizeMatchDir(projectName);
    const allPending = listApprovalRequests(db, { status: 'pending', limit: 40, skipExpire: !saveArtifact }).approvals || [];
    const scopedPending = allPending.filter((a) => {
      if (!a.project_dir) return true;
      const ap = normalizeMatchDir(a.project_dir);
      if (!ap) return true;
      if (ap === normTarget || ap.startsWith(`${normTarget}/`)) return true;
      return Boolean(normName && !ap.includes('/') && ap === normName);
    });
    pendingApprovals = { approvals: scopedPending.slice(0, 6), counts: { pending: scopedPending.length } };
  } catch { /* optional if mocked db */ }

  let room = null;
  const effectiveRoomId = roomId || findRoomForProjectDir(db, dir)?.room_id || null;
  if (effectiveRoomId) {
    try { room = getRoomStatus(db, effectiveRoomId, { readOnly: !saveArtifact }); } catch { room = null; }
  }

  // Build STABLE cacheable prefix first so LLM KV prefix caching hits across repeated handoffs,
  // placing volatile timestamps, git status, recent tasks, and lease expiry tails at the bottom.
  let dedupedItems = 0;

  const seenGuardrails = new Set();
  const dedupedLessons = [];
  for (const l of lessons) {
    const cleanGuardrail = String(l.guardrail || '').replace(/\s+/g, ' ').trim();
    const key = cleanGuardrail.toLowerCase();
    if (!key || seenGuardrails.has(key)) {
      dedupedItems += 1;
      continue;
    }
    seenGuardrails.add(key);
    dedupedLessons.push({ member: l.member, line: `- [${l.member}] ${cleanGuardrail}` });
  }
  dedupedLessons.sort((a, b) => a.line.localeCompare(b.line));

  const seenMemory = new Set();
  const dedupedMemories = [];
  const dedupedMemoryEntries = [];
  const sortedMemories = [...memories].sort((a, b) => String(a.slug || '').localeCompare(String(b.slug || '')));
  for (const m of sortedMemories) {
    const body = String(m.preview ?? m.content ?? m.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 220);
    const key = `${String(m.slug || '').trim().toLowerCase()}::${String(m.title || '').trim().toLowerCase()}::${body.toLowerCase()}`;
    if (seenMemory.has(key)) {
      dedupedItems += 1;
      continue;
    }
    seenMemory.add(key);
    dedupedMemories.push(`- **${m.title}** (\`${m.slug}\`): ${body}`);
    dedupedMemoryEntries.push({ slug: String(m.slug || ''), title: String(m.title || ''), preview: body });
  }

  const stableLines = [
    '# CollabHub Context Handoff Pack',
    `- **Project**: \`${dir}\`${gitBranch ? ` (branch \`${gitBranch}\`)` : ''}`,
    ...(targetMember ? [`- **Target Agent**: \`${targetMember}\``] : []),
    ...(room ? [`- **Shared Room**: \`${room.name}\``] : []),
    ...(dedupedLessons.length ? ['', '## Active Runtime Guardrails', ...dedupedLessons.map((d) => d.line)] : []),
    ...(dedupedMemories.length ? ['', '## Key Project Memory Notes', ...dedupedMemories] : []),
    ...(graphDigest ? ['', '## Dual-Graph & Approval Gates', graphDigest] : []),
  ];

  const stablePrefix = stableLines.join('\n');
  const generatedAt = new Date().toISOString();

  const volatileLines = [
    '',
    '<!-- volatile-runtime-state -->',
    '## Snapshot Metadata',
    `- **Generated**: ${generatedAt}`,
    ...(room ? [`- **Active Room Claims**: ${room.active_claims.length}`] : []),
    '',
    '## Git Working Tree',
    gitStatus.length ? gitStatus.map((l) => `- \`${l}\``).join('\n') : '- (clean or not a git repository)',
    ...(gitDiffStat ? ['', '```text', gitDiffStat.slice(0, 1800), '```'] : []),
    '',
    '## Recent Tasks',
    ...(recentTasks.length
      ? recentTasks.map((t) => `- \`${t.task_id}\` [${t.member}:${t.state}] ${t.title}${t.error_code ? ` (${t.error_code})` : ''}`)
      : ['- (none)']),
    ...(openComments.length ? ['', '## Open Diff Review Comments', ...openComments.map((c) => `- \`${c.task_id}\` ${c.file_path}:${c.line_no ?? '?'} (${c.author}): ${c.body}`)] : []),
    ...(room ? [
      '',
      '## Shared Room Leases & Log Tail',
      ...(room.active_claims.length
        ? room.active_claims.map((c) => `- CLAIM \`${c.path_glob}\` owned by \`${c.owner_agent}\` until ${c.lease_expires_at}`)
        : ['- No active exclusive claims']),
      ...room.logs.slice(0, 8).map((l) => `- LOG ${l.created_at} [${l.actor}] ${l.message}`),
      ...(room.inbox_files?.length
        ? ['', '## Staged Room Inbox Deliverables', ...room.inbox_files.slice(0, 15).map((f) => `- \`inbox/${f.agent}/${f.rel_path}\``)]
        : []),
    ] : []),
    ...(pendingApprovals.counts.pending > 0 ? [
      '',
      graphDigest ? '### Pending Approvals' : '## Dual-Graph & Approval Gates',
      `- **Pending Approvals**: ${pendingApprovals.counts.pending}`,
      ...pendingApprovals.approvals.slice(0, 4).map((a) => `  * \`${a.approval_id}\` [${a.risk_level}] ${a.summary}`),
    ] : []),
  ];

  const cap = Math.max(2048, Math.min(128000, Number(maxBytes) || 24000));
  const outFormat = format === 'toon' ? 'toon' : 'markdown';
  let finalText = '';
  let redacted = false;
  let byteLen = 0;
  let estimatedTokens = 0;
  let stablePrefixTokens = 0;
  let cachePrefixSha256 = '';
  let toonSavings = null;
  let compressionMeta = null;

  if (outFormat === 'toon') {
    const structuredStable = {
      project: projectName || dir,
      git_branch: gitBranch || null,
      room_id: room?.room_id || null,
      target_member: targetMember || null,
      guardrails: dedupedLessons.map((d) => ({ member: d.member, line: d.line.replace(/^- /, '') })),
      memory_notes: dedupedMemoryEntries,
    };
    const structuredFull = {
      ...structuredStable,
      git: {
        branch: gitBranch || null,
        status_lines: gitStatus,
        diffstat_lines: gitDiffStat ? gitDiffStat.split(/\r?\n/).filter(Boolean).slice(0, 30) : [],
      },
      recent_tasks: recentTasks.map((t) => ({
        task_id: t.task_id,
        member: t.member,
        state: t.state,
        title: t.title,
        error_code: t.error_code || '',
      })),
      active_claims: room ? room.active_claims.map((c) => ({
        path_glob: c.path_glob,
        owner_agent: c.owner_agent,
        lease_expires_at: c.lease_expires_at,
      })) : [],
      pending_approvals: pendingApprovals.approvals.slice(0, 6).map((a) => ({
        approval_id: a.approval_id,
        risk_level: a.risk_level,
        summary: a.summary,
      })),
    };
    const encodedFull = encodeToon(structuredFull);
    const encodedStable = encodeToon(structuredStable);
    const { text: redFull, redacted: wasRedacted } = redactArtifactSecrets(encodedFull);
    const { text: redStable } = redactArtifactSecrets(encodedStable);
    redacted = wasRedacted;
    finalText = truncateUtf8Bytes(redFull, cap);
    if (compress) {
      const comp = compressContextPayload(finalText, { mode: 'text', maxChars: cap });
      finalText = comp.text;
      compressionMeta = {
        original_chars: comp.original_chars,
        compressed_chars: comp.compressed_chars,
        saved_chars: comp.saved_chars,
        saved_pct: comp.saved_pct,
        saved_tokens_est: comp.saved_tokens_est,
        techniques: comp.techniques,
      };
    }
    byteLen = Buffer.byteLength(finalText, 'utf8');
    estimatedTokens = Math.ceil(byteLen / 4);
    const retainedStable = truncateUtf8Bytes(redStable, byteLen);
    stablePrefixTokens = Math.min(estimatedTokens, Math.ceil(Buffer.byteLength(retainedStable, 'utf8') / 4));
    cachePrefixSha256 = createHash('sha256').update(retainedStable, 'utf8').digest('hex');
    toonSavings = estimateToonSavings(structuredFull);
  } else {
    let volatileBody = volatileLines.join('\n');
    if (compress) {
      const comp = compressContextPayload(volatileBody, {
        mode: 'auto',
        maxChars: Math.max(1024, cap - Buffer.byteLength(stablePrefix, 'utf8') - 32),
      });
      volatileBody = comp.text;
      compressionMeta = {
        original_chars: comp.original_chars,
        compressed_chars: comp.compressed_chars,
        saved_chars: comp.saved_chars,
        saved_pct: comp.saved_pct,
        saved_tokens_est: comp.saved_tokens_est,
        techniques: comp.techniques,
      };
    }
    const boundedRaw = truncateUtf8Bytes(`${stablePrefix}\n${volatileBody}`, cap);
    const { text: redactedMd, redacted: wasRedacted } = redactArtifactSecrets(boundedRaw);
    redacted = wasRedacted;
    finalText = Buffer.byteLength(redactedMd, 'utf8') > cap ? truncateUtf8Bytes(redactedMd, cap) : redactedMd;
    byteLen = Buffer.byteLength(finalText, 'utf8');
    estimatedTokens = Math.ceil(byteLen / 4);
    const markerIdx = finalText.indexOf('<!-- volatile-runtime-state -->');
    const retainedStablePrefix = (markerIdx >= 0 ? finalText.slice(0, markerIdx) : finalText).replace(/\n+$/g, '');
    cachePrefixSha256 = createHash('sha256').update(retainedStablePrefix, 'utf8').digest('hex');
    stablePrefixTokens = Math.min(estimatedTokens, Math.ceil(Buffer.byteLength(retainedStablePrefix, 'utf8') / 4));
  }

  let artifact = null;
  if (saveArtifact) {
    artifact = putArtifact(db, {
      roomId: room?.room_id || null,
      project: dir ? path.basename(dir) : 'workspace',
      name: `handoff-${targetMember || 'team'}.${outFormat === 'toon' ? 'toon' : 'md'}`,
      content: finalText,
      mimeType: outFormat === 'toon' ? 'text/plain' : 'text/markdown',
      author: 'collab-hub',
      tags: ['handoff', outFormat, ...(targetMember ? [targetMember] : [])],
    });
  }

  return {
    generated_at: generatedAt,
    project_dir: dir,
    git_branch: gitBranch || null,
    target_member: targetMember || null,
    format: outFormat,
    secrets_redacted: redacted,
    bytes: byteLen,
    estimated_tokens: estimatedTokens,
    stable_prefix_tokens: stablePrefixTokens,
    cache_prefix_sha256: cachePrefixSha256,
    deduped_items: dedupedItems,
    ...(toonSavings ? { toon_savings: toonSavings } : {}),
    ...(compressionMeta ? { compression: compressionMeta } : {}),
    markdown: finalText,
    artifact,
    summary: {
      git_changed_files: gitStatus.length,
      recent_tasks: recentTasks.length,
      open_comments: openComments.length,
      active_room_claims: room ? room.active_claims.length : 0,
      guardrails: dedupedLessons.length,
      dual_graph_assets: graphCov ? graphCov.total_assets : 0,
      dual_graph_coverage_pct: graphCov ? graphCov.coverage_pct : 0,
      pending_approvals: pendingApprovals.counts.pending,
    },
  };
}
