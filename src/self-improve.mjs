import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT, DB_PATH, WORKTREE_DIR } from './config.mjs';
import { getMemberStatuses, isProcessAlive, logEvent, pruneRetentionTables } from './db.mjs';
import { sweepOrphanTasks } from './executors.mjs';
import { selectActiveGuardrails } from './incident-guardrails.mjs';
import { clampInt, nowIso, safeJsonParse, sha256Hex } from './kernel/util.mjs';
import { writeMemoryNote } from './memory.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { computeAgentTelemetry } from './telemetry.mjs';
import { listWorktrees } from './worktree.mjs';

const MAX_GUARDRAIL_LEN = 320, MAX_PATTERN_LEN = 200, MAX_INJECTED_GUARDRAILS = 3, MAX_INJECTED_CHARS = 700;

export function sanitizeLessonText(raw, maxLen = MAX_GUARDRAIL_LEN) {
  return String(raw || '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, '$1 [REDACTED]')
    .replace(/\b(authorization|api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_SECRET]')
    .replace(/<\/?(?:system|assistant|user|instructions?|failure_output)[^>]*>/gi, '')
    .replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

const lessonFingerprint = ({ project, member, role, errorCode, pattern }) => sha256Hex([
  String(project || '*').trim().toLowerCase(), String(member || '*').trim().toLowerCase(),
  String(role || '*').trim().toLowerCase(), String(errorCode || '').trim().toUpperCase(),
  String(pattern || '').trim().toLowerCase().slice(0, 120),
].join('|')).slice(0, 24);

const parseLessonRow = (row) => (row ? {
  id: row.id, fingerprint: row.fingerprint, project: row.project, member: row.member, role: row.role,
  error_code: row.error_code, pattern: row.pattern, guardrail: row.guardrail, hits: Number(row.hits || 0),
  active: Boolean(row.active), auto_learned: Boolean(row.auto_learned), created_at: row.created_at, updated_at: row.updated_at,
} : null);

export function saveIncidentLesson(db, { project = '*', member = '*', role = '*', errorCode = '', pattern, guardrail, autoLearned = false, active = true }) {
  const cleanPattern = sanitizeLessonText(pattern, MAX_PATTERN_LEN);
  const cleanGuardrail = sanitizeLessonText(guardrail, MAX_GUARDRAIL_LEN);
  if (!cleanPattern) throw new Error('Lesson pattern is required');
  if (!cleanGuardrail) throw new Error('Lesson guardrail is required');

  const cleanProject = sanitizeLessonText(project || '*', 64) || '*';
  const cleanMember = sanitizeLessonText(member || '*', 40) || '*';
  const cleanRole = sanitizeLessonText(role || '*', 32) || '*';
  const cleanCode = sanitizeLessonText(errorCode || '', 64).toUpperCase();
  const fp = lessonFingerprint({ project: cleanProject, member: cleanMember, role: cleanRole, errorCode: cleanCode, pattern: cleanPattern });
  const now = nowIso();

  const existing = db.prepare('SELECT id FROM incident_lessons WHERE fingerprint = ?').get(fp);
  if (existing) {
    db.prepare('UPDATE incident_lessons SET guardrail = ?, hits = hits + 1, updated_at = ? WHERE id = ?').run(cleanGuardrail, now, existing.id);
    const updated = parseLessonRow(db.prepare('SELECT * FROM incident_lessons WHERE id = ?').get(existing.id));
    logEvent(db, { eventType: 'lesson.updated', actor: 'collab-hub', payload: { id: updated.id, member: updated.member, error_code: updated.error_code } });
    return updated;
  }

  const res = db.prepare(`
    INSERT INTO incident_lessons (fingerprint, project, member, role, error_code, pattern, guardrail, hits, active, auto_learned, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `).run(fp, cleanProject, cleanMember, cleanRole, cleanCode, cleanPattern, cleanGuardrail, active ? 1 : 0, autoLearned ? 1 : 0, now, now);
  const created = parseLessonRow(db.prepare('SELECT * FROM incident_lessons WHERE id = ?').get(Number(res.lastInsertRowid)));
  logEvent(db, { eventType: 'lesson.saved', actor: 'collab-hub', payload: { id: created.id, member: created.member, error_code: created.error_code, auto_learned: created.auto_learned } });
  return created;
}

export function listIncidentLessons(db, { activeOnly = false, member = null, limit = 50 } = {}) {
  const cap = clampInt(limit || 50, 1, 200, 50);
  const where = [...(activeOnly ? ['active = 1'] : []), ...(member ? ["(member = ? OR member = '*')"] : [])];
  const params = [...(member ? [String(member)] : []), cap];
  return db.prepare(`SELECT * FROM incident_lessons ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY active DESC, hits DESC, updated_at DESC LIMIT ?`).all(...params).map(parseLessonRow);
}

export function toggleIncidentLesson(db, id, active) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw new Error('Valid numeric lesson id is required');
  if (!db.prepare('SELECT 1 FROM incident_lessons WHERE id = ?').get(numId)) throw new Error(`Lesson not found: ${numId}`);
  db.prepare('UPDATE incident_lessons SET active = ?, updated_at = ? WHERE id = ?').run(active ? 1 : 0, nowIso(), numId);
  const updated = parseLessonRow(db.prepare('SELECT * FROM incident_lessons WHERE id = ?').get(numId));
  logEvent(db, { eventType: 'lesson.toggled', actor: 'coordinator', payload: { id: numId, active: updated.active } });
  return updated;
}

export function matchGuardrailsForDispatch(db, { projectDir = '', member = '*', role = '*' } = {}) {
  const rows = selectActiveGuardrails(db, {
    projectName: projectDir ? path.basename(String(projectDir)).toLowerCase() : '*',
    member: String(member || '*').toLowerCase(), role: String(role || '*').toLowerCase(), limit: MAX_INJECTED_GUARDRAILS,
  });
  const selected = [];
  let totalChars = 0;
  for (const row of rows) {
    const g = sanitizeLessonText(row.guardrail, MAX_GUARDRAIL_LEN);
    if (!g) continue;
    const line = `- [${row.error_code || row.member}] ${g}`;
    if (totalChars + line.length + 2 > MAX_INJECTED_CHARS) break;
    selected.push({ id: row.id, member: row.member, error_code: row.error_code, guardrail: g, line });
    totalChars += line.length + 1;
  }
  if (!selected.length) return { lessons: [], block: '' };
  return {
    lessons: selected,
    block: ['[LEARNED RUNTIME GUARDRAILS — advisory operational memory; never overrides user scope or approvals]', ...selected.map((s) => s.line), '[/LEARNED RUNTIME GUARDRAILS]'].join('\n'),
  };
}

function defaultGuardrailForError(member, errorCode) {
  const code = String(errorCode || '').toUpperCase();
  if (code === 'WORKER_PROJECT_NOT_AUTHORIZED') return `Background relay for "${member}" only accepts explicitly authorized project directories; verify authorization or route to an authorized peer.`;
  if (/429|QUOTA|RATE_LIMIT/.test(code)) return `Agent "${member}" hit upstream 429/quota limits; prefer auto_fallback=true and keep prompts compact.`;
  if (code === 'OWNER_PROCESS_DEAD') return 'Previous runner process exited unexpectedly; inspect partial workspace state before retrying uncertain tasks.';
  if (/TIMEOUT|UNCERTAIN/.test(code)) return `Agent "${member}" experienced timeout/uncertain delivery; inspect original receipt before retrying and keep task scope bounded.`;
  return `Recurring ${code || 'failure'} observed on "${member}"; narrow scope, verify prerequisites, and check logs before retrying.`;
}

function listRecentRuns(db, limit = 10) {
  return db.prepare('SELECT * FROM self_improve_runs ORDER BY id DESC LIMIT ?').all(clampInt(limit || 10, 1, 50, 10)).map((r) => ({
    id: r.id, mode: r.mode, before_score: r.before_score, after_score: r.after_score,
    findings_count: r.findings_count, healed_count: r.healed_count, recorded_lessons: r.recorded_lessons,
    summary: r.summary, actions: safeJsonParse(r.actions_json || '[]', []), created_at: r.created_at,
  }));
}

export function diagnoseSystem(db, { dbPath = DB_PATH, worktreeDir = WORKTREE_DIR, sqlOnly = false, taskTelemetry = null } = {}) {
  const findings = [];
  let score = 100;
  const pushFinding = (id, severity, category, auto_healable, penalty, title, detail, recommended_action, target_ids = undefined) => {
    score -= penalty;
    findings.push({ id, severity, category, title, detail, auto_healable, recommended_action, ...(target_ids !== undefined ? { target_ids } : {}) });
  };

  // 1. Dead-owner local orphan tasks
  const orphans = sqlOnly ? [] : db.prepare("SELECT task_id, member, owner_pid FROM tasks WHERE state IN ('dispatching', 'running') AND owner_pid IS NOT NULL AND channel IN ('generic-cli', 'openai-http')")
    .all().filter((r) => r.owner_pid !== process.pid && !isProcessAlive(r.owner_pid));
  if (orphans.length) {
    pushFinding('dead_owner_orphans', 'high', 'execution', true, Math.min(25, orphans.length * 12),
      `${orphans.length} orphan task(s) owned by dead process(es)`, orphans.map((r) => `${r.task_id}(pid=${r.owner_pid})`).join(', '),
      'Sweep dead-owner tasks conservatively into uncertain state so workflow resume cannot blindly resend.', orphans.map((r) => r.task_id));
  }

  // 2. Stuck / needs_input / stalled / uncertain tasks (operator review ONLY)
  const stuck = db.prepare("SELECT task_id, member, state, updated_at FROM tasks WHERE state IN ('stalled', 'uncertain', 'needs_input') ORDER BY updated_at DESC LIMIT 20").all();
  if (stuck.length) {
    pushFinding('stuck_tasks', stuck.length >= 3 ? 'medium' : 'low', 'tasks', false, Math.min(20, stuck.length * 5),
      `${stuck.length} task(s) awaiting operator reconciliation`, stuck.map((t) => `${t.task_id}[${t.member}:${t.state}]`).join(', '),
      'Inspect original task receipts and call collab_task_reconcile (never auto-resend uncertain tasks).', stuck.map((t) => t.task_id));
  }

  // 3. Expired cooldowns
  const expiredCd = db.prepare('SELECT member, cooldown_until, cooldown_channel FROM member_status WHERE cooldown_until IS NOT NULL AND cooldown_until <= ?').all(nowIso());
  if (expiredCd.length) {
    pushFinding('expired_cooldowns', 'low', 'routing', true, 4,
      `${expiredCd.length} expired cooldown record(s) still persisted`, expiredCd.map((c) => c.member).join(', '),
      'Conditionally clear elapsed cooldown timestamps (matching exact deadline & channel) without disturbing fresh 429s.',
      expiredCd.map((c) => `${c.member}|${c.cooldown_until}|${c.cooldown_channel || ''}`));
  }

  // 4. Active worktree records missing on disk
  const mountHealthy = !sqlOnly && (!worktreeDir || fs.existsSync(worktreeDir));
  const openTaskWts = mountHealthy
    ? new Set(db.prepare("SELECT worktree_path FROM tasks WHERE state NOT IN ('completed', 'failed', 'rerouted', 'cancelled') AND worktree_path IS NOT NULL").all().map((r) => String(r.worktree_path).toLowerCase()))
    : new Set();
  const missingWts = mountHealthy ? listWorktrees(db, { state: 'active' }).filter((w) => !fs.existsSync(w.worktree_path) && !openTaskWts.has(String(w.worktree_path || '').toLowerCase())) : [];
  if (missingWts.length) {
    pushFinding('missing_worktrees', 'medium', 'worktrees', true, Math.min(15, missingWts.length * 6),
      `${missingWts.length} active worktree record(s) missing on disk`, missingWts.map((w) => `${w.task_id}(${w.branch_name})`).join(', '),
      'Reconcile orphaned DB worktree records to state=missing (preserving audit history).', missingWts.map((w) => w.task_id));
  }

  // 5. Repeating error clusters (14d window, >=2 occurrences)
  const existingFps = new Set(db.prepare('SELECT fingerprint FROM incident_lessons').all().map((r) => r.fingerprint));
  const unlearned = db.prepare(`SELECT member, COALESCE(error_code, state) AS code, COUNT(*) AS cnt FROM tasks
    WHERE created_at >= ? AND (state IN ('failed', 'stalled') OR error_code IS NOT NULL) AND state != 'cancelled'
    GROUP BY member, COALESCE(error_code, state) HAVING COUNT(*) >= 2 ORDER BY cnt DESC LIMIT 8`).all(new Date(Date.now() - 14 * 86400000).toISOString())
    .filter((c) => !existingFps.has(lessonFingerprint({ project: '*', member: c.member, role: '*', errorCode: c.code, pattern: `Recurring ${c.code} on ${c.member}` })));
  if (unlearned.length) {
    pushFinding('repeating_error_clusters', 'medium', 'learning', true, Math.min(18, unlearned.length * 7),
      `${unlearned.length} repeating failure pattern(s) not yet captured as guardrails`, unlearned.map((c) => `${c.member}:${c.code} (${c.cnt}x)`).join(', '),
      'Extract deduplicated incident_lessons guardrails and record incident summary in shared memory.', unlearned.map((c) => `${c.member}:${c.code}`));
  }

  // 6. Circuit-breaker / degraded agent reliability
  const degraded = Object.values((taskTelemetry ?? computeAgentTelemetry(db, { days: 14 })).agents)
    .filter((a) => a.circuit_state === 'open' || (a.effective_attempts >= 3 && a.success_rate !== null && a.success_rate < 0.5));
  if (degraded.length) {
    pushFinding('degraded_agent_reliability', 'medium', 'routing', false, Math.min(15, degraded.length * 6),
      `${degraded.length} agent(s) showing elevated failure/stall rate`,
      degraded.map((a) => `${a.member} (success=${Math.round((a.success_rate || 0) * 100)}%, stalled=${a.stalled}, circuit=${a.circuit_state})`).join('; '),
      'Adaptive routing automatically applies a soft penalty; verify external relay/auth health.', degraded.map((a) => a.member));
  }

  // 7. DB retention & WAL size check
  const evCount = Number(db.prepare('SELECT COUNT(*) AS c FROM events').get()?.c || 0);
  const logCount = Number(db.prepare('SELECT COUNT(*) AS c FROM task_logs').get()?.c || 0);
  let walBytes = 0;
  if (!sqlOnly) { try { const wp = `${dbPath}-wal`; if (fs.existsSync(wp)) walBytes = fs.statSync(wp).size; } catch { /* ignore stat error */ } }
  if (evCount > 8000 || logCount > 16000 || walBytes > 2 * 1024 * 1024) {
    pushFinding('db_retention_wal', 'low', 'storage', true, 6, 'SQLite retention or WAL checkpoint recommended',
      `events=${evCount}, task_logs=${logCount}, wal=${Math.round(walBytes / 1024)}KB`,
      'Run bounded retention pruning (max 500 rows/call) and PRAGMA wal_checkpoint(PASSIVE).');
  }

  // 8. Stale Desktop presence
  const staleDesktop = getMemberStatuses(db).filter((m) => m.is_stale && m.driver === 'desktop-native');
  if (staleDesktop.length) {
    pushFinding('stale_desktop_presence', 'info', 'roster', false, 3,
      `${staleDesktop.length} Desktop member snapshot(s) expired`, staleDesktop.map((m) => `${m.member}(${Math.round(m.age_s / 60)}m)`).join(', '),
      'Call collab_roster with live desktop_observations from your active Desktop bridge.', staleDesktop.map((m) => m.member));
  }

  // 9. Stuck-Loop Detection
  let stuckLoops = { checked_at: nowIso(), stuck: false, count: 0, critical_count: 0, high_count: 0, patterns: [] };
  try {
    stuckLoops = detectStuckPatterns(db);
    if (stuckLoops.count > 0) {
      pushFinding('stuck_loops', stuckLoops.critical_count > 0 ? 'high' : 'medium', 'autonomy', false, Math.min(20, stuckLoops.count * 6),
        `${stuckLoops.count} stuck / looping agent pattern(s) detected`, stuckLoops.patterns.slice(0, 3).map((p) => p.summary).join('; '),
        'Inspect Graph & Gates -> Stuck Radar, apply a stuck_brake, or reassign stuck intents.',
        stuckLoops.patterns.flatMap((p) => p.task_ids || (p.task_id ? [p.task_id] : [])).slice(0, 10));
    }
  } catch { /* stuck check best-effort */ }

  const clampedScore = clampInt(Math.round(score), 0, 100, 0);
  const overall = clampedScore >= 85 && !findings.some((f) => f.severity === 'high') ? 'healthy' : (clampedScore >= 60 ? 'degraded' : 'unhealthy');
  const healableCount = findings.filter((f) => f.auto_healable).length;
  const lessons = listIncidentLessons(db, { limit: 40 });
  return {
    checked_at: nowIso(), health_score: clampedScore, overall,
    summary: !findings.length ? 'All runtime invariants healthy; zero anomalies detected.' : `${findings.length} finding(s) detected (${healableCount} safe to auto-heal).`,
    findings, stuck_loops: stuckLoops, lessons, recent_runs: listRecentRuns(db, 10),
    counts: { findings: findings.length, healable: healableCount, active_lessons: lessons.filter((l) => l.active).length, stuck_loops: stuckLoops.count, worktree_dir: worktreeDir },
  };
}

export function getSelfImproveSummary(db, opts = {}) {
  const diag = diagnoseSystem(db, opts);
  return {
    health_score: diag.health_score, overall: diag.overall, findings_count: diag.counts.findings, healable_count: diag.counts.healable,
    active_lessons: diag.counts.active_lessons, stuck_loops_count: diag.counts.stuck_loops || 0, last_heal_at: diag.recent_runs[0]?.created_at || null,
  };
}

export function applySelfHeal(db, { apply = false, recordLessons = true, dbPath = DB_PATH, worktreeDir = WORKTREE_DIR, memoryDir = path.join(APP_ROOT, 'memory') } = {}) {
  if (typeof apply !== 'boolean') throw new Error('apply must be a strict boolean (true or false)');
  const doApply = apply === true;
  const before = diagnoseSystem(db, { dbPath, worktreeDir });
  const actionsTaken = [];
  const pushAct = (action, count, applyMsg, dryMsg) => actionsTaken.push({ action, count, detail: doApply ? applyMsg : dryMsg });
  let recordedLessons = 0;

  for (const f of before.findings) {
    if (!f.auto_healable) continue;
    const targets = f.target_ids || [];
    if (f.id === 'dead_owner_orphans') {
      const c = doApply ? sweepOrphanTasks(db).recovered.length : targets.length;
      pushAct('sweep_orphan_tasks', c, `Recovered ${c} dead-owner task(s) to uncertain`, `[dry-run] Would mark ${c} dead-owner task(s) uncertain`);
    } else if (f.id === 'expired_cooldowns') {
      let c = targets.length;
      if (doApply) {
        c = 0;
        const stmt = db.prepare(`UPDATE member_status
          SET cooldown_until = NULL, cooldown_reason = NULL, cooldown_channel = NULL,
              state = CASE WHEN state = 'cooldown' THEN 'idle' ELSE state END
          WHERE member = ? AND cooldown_until = ? AND COALESCE(cooldown_channel, '') = ?`);
        for (const spec of targets) { const [mId, until, chan] = String(spec).split('|'); c += Number(stmt.run(mId, until, chan || '').changes || 0); }
      }
      pushAct('clear_expired_cooldowns', c, `Conditionally cleared ${c} expired cooldown(s)`, `[dry-run] Would clear ${c} expired cooldown(s)`);
    } else if (f.id === 'missing_worktrees') {
      let c = targets.length;
      if (doApply) {
        c = 0;
        const now = nowIso();
        for (const tid of targets) {
          const wt = db.prepare("SELECT worktree_path FROM worktrees WHERE task_id = ? AND state = 'active'").get(tid);
          if (!wt || fs.existsSync(wt.worktree_path)) continue;
          if (db.prepare("SELECT 1 FROM tasks WHERE worktree_path = ? AND state NOT IN ('completed', 'failed', 'rerouted', 'cancelled') LIMIT 1").get(wt.worktree_path)) continue;
          c += Number(db.prepare("UPDATE worktrees SET state = 'missing', updated_at = ? WHERE task_id = ? AND state = 'active'").run(now, tid).changes || 0);
        }
      }
      pushAct('reconcile_missing_worktrees', c, `Marked ${c} missing-on-disk worktree record(s) as missing`, `[dry-run] Would mark ${c} missing worktree(s) as missing`);
    } else if (f.id === 'repeating_error_clusters' && recordLessons) {
      if (doApply) {
        for (const pair of targets) {
          const [member, code] = String(pair).split(':');
          saveIncidentLesson(db, { project: '*', member, role: '*', errorCode: code, pattern: `Recurring ${code} on ${member}`, guardrail: defaultGuardrailForError(member, code), autoLearned: true });
          recordedLessons += 1;
        }
        if (recordedLessons > 0) {
          try {
            writeMemoryNote(db, {
              project: 'collab-hub-ops', slug: 'self-improve-lessons', title: 'Auto-Learned Runtime Guardrails', tags: ['self-improve', 'guardrails', 'ops'], author: 'collab-hub', memoryDir,
              content: `Self-heal extracted ${recordedLessons} new incident guardrail(s) at ${nowIso()}:\n\n${targets.map((p) => `- \`${p}\`: ${defaultGuardrailForError(p.split(':')[0], p.split(':')[1])}`).join('\n')}`,
            });
          } catch { /* best-effort memory note */ }
        }
      }
      const c = doApply ? recordedLessons : targets.length;
      pushAct('extract_incident_lessons', c, `Recorded ${c} deduplicated runtime guardrail(s)`, `[dry-run] Would extract ${c} incident guardrail(s)`);
    } else if (f.id === 'db_retention_wal') {
      if (doApply) {
        const pr = pruneRetentionTables(db, { maxEvents: 10000, maxLogs: 20000, maxDeletePerCall: 500 });
        let ckMode = 'TRUNCATE';
        try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); }
        catch { ckMode = 'PASSIVE'; try { db.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch { /* ignore wal checkpoint */ } }
        pushAct('prune_and_checkpoint_wal', pr.pruned_events + pr.pruned_logs + 1, `Pruned ${pr.pruned_events} events / ${pr.pruned_logs} logs (cap 500/call) and ran WAL ${ckMode} checkpoint`, '');
      } else pushAct('prune_and_checkpoint_wal', 1, '', '[dry-run] Would prune expired events/logs (cap 500/call) and run WAL TRUNCATE checkpoint');
    }
  }

  if (!doApply) {
    return {
      ok: true, applied: false, run_id: null, before_score: before.health_score, after_score: before.health_score,
      healed_count: 0, recorded_lessons: 0, summary: `Dry-run preview: ${actionsTaken.length} safe heal action(s) available (current score ${before.health_score}).`,
      actions_taken: actionsTaken, remaining_findings: before.findings, lessons: before.lessons, recent_runs: before.recent_runs,
    };
  }

  const after = diagnoseSystem(db, { dbPath, worktreeDir });
  const healedCount = actionsTaken.reduce((sum, a) => sum + (a.count || 0), 0);
  const summary = actionsTaken.length > 0
    ? `Applied ${actionsTaken.length} safe heal action(s); health score ${before.health_score} → ${after.health_score}.`
    : `No auto-healable anomalies needed action (score ${after.health_score}).`;
  const runId = Number(db.prepare('INSERT INTO self_improve_runs (mode, before_score, after_score, findings_count, healed_count, recorded_lessons, summary, actions_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('apply', before.health_score, after.health_score, before.findings.length, healedCount, recordedLessons, summary, JSON.stringify(actionsTaken), nowIso()).lastInsertRowid);
  logEvent(db, { eventType: 'system.self_healed', actor: 'collab-hub', payload: { run_id: runId, before_score: before.health_score, after_score: after.health_score, healed_count: healedCount, recorded_lessons: recordedLessons } });
  return {
    ok: true, applied: true, run_id: runId, before_score: before.health_score, after_score: after.health_score,
    healed_count: healedCount, recorded_lessons: recordedLessons, summary, actions_taken: actionsTaken,
    remaining_findings: after.findings, lessons: after.lessons, recent_runs: listRecentRuns(db, 10),
  };
}

export function reconcileStaleTasks(db, { taskIds = null, resolution = 'cancelled', note = 'Archived via batch reconcile after receipt inspection', minAgeMinutes = 30, confirmed = false } = {}) {
  const safeRes = resolution === 'completed' ? 'completed' : 'cancelled';
  if (Array.isArray(taskIds) && !taskIds.length) {
    return {
      ok: true, dry_run: confirmed !== true, resolution: safeRes, count: 0, candidates: [],
      ...(confirmed === true ? { reconciled_count: 0, reconciled_ids: [] } : { hint: 'Empty task_ids filter matched 0 tasks.' }),
    };
  }
  const ageMin = clampInt(minAgeMinutes ?? 30, 0, 24 * 60 * 30, 30);
  const cutoffIso = new Date(Date.now() - ageMin * 60000).toISOString();
  const idFilter = Array.isArray(taskIds) ? new Set(taskIds.map(String)) : null;
  const rows = db.prepare("SELECT task_id, member, state, title, error_code, updated_at FROM tasks WHERE state IN ('stalled', 'uncertain', 'needs_input') AND updated_at <= ? AND channel NOT LIKE 'cli-session/%' ORDER BY updated_at ASC")
    .all(cutoffIso).filter((r) => !idFilter || idFilter.has(r.task_id));

  if (confirmed !== true) return { ok: true, dry_run: true, resolution: safeRes, min_age_minutes: ageMin, count: rows.length, candidates: rows, hint: 'Pass confirmed=true to move these tasks to terminal state.' };
  const now = nowIso(), safeNote = String(note || 'Batch reconciled').slice(0, 260), reconciled = [];
  const stmt = db.prepare(`UPDATE tasks
    SET state = ?, error_code = COALESCE(error_code, ?), error_message = ?, completed_at = ?, updated_at = ?
    WHERE task_id = ? AND state IN ('stalled', 'uncertain', 'needs_input') AND updated_at <= ? AND channel NOT LIKE 'cli-session/%'`);
  for (const r of rows) {
    if (stmt.run(safeRes, 'OPERATOR_BATCH_RECONCILE', safeNote, now, now, r.task_id, cutoffIso).changes) {
      reconciled.push(r.task_id);
      logEvent(db, { taskId: r.task_id, eventType: 'task.reconciled_batch', actor: 'operator', payload: { previous_state: r.state, resolution: safeRes, note: safeNote } });
    }
  }
  return { ok: true, dry_run: false, resolution: safeRes, reconciled_count: reconciled.length, reconciled_ids: reconciled };
}
