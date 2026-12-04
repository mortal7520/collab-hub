import { bindStudioTabs, renderPlainDiff } from './studio-dom.js';

function buildDemoSkillsHub() {
  return {
    scanned_at: new Date().toISOString(),
    project_name: 'collab-demo',
    clients: [
      { id: 'antigravity', name: 'Antigravity', exists: true, skills_count: 3 },
      { id: 'claude', name: 'Claude Code', exists: true, skills_count: 2 },
      { id: 'codex', name: 'Codex', exists: true, skills_count: 2 },
      { id: 'cursor', name: 'Cursor', exists: false, skills_count: 0 },
    ],
    skills: [
      {
        name: 'worktree-review', title: 'worktree-review',
        description: 'Structured inline diff review and merge-queue pre-flight checklist for coding agents.',
        canonical_client: 'antigravity', canonical_hash: '7f41c8a9e2b1034d', bytes: 2480, files_count: 2,
        client_presence: { antigravity: 'present', claude: 'present', codex: 'drifted', cursor: 'missing' },
      },
      {
        name: 'multi-agent-handoff', title: 'multi-agent-handoff',
        description: 'Zero-ambiguity cross-model handoff contract with receipt IDs and file leases.',
        canonical_client: 'antigravity', canonical_hash: '3a90e5c1f4028b19', bytes: 3120, files_count: 3,
        client_presence: { antigravity: 'present', claude: 'present', codex: 'present', cursor: 'missing' },
      },
      {
        name: 'release-hygiene', title: 'release-hygiene',
        description: 'Privacy scan, zero-dep test suite verification, and changelog drafting before tagging.',
        canonical_client: 'antigravity', canonical_hash: '9c114d72ab84e01c', bytes: 1840, files_count: 1,
        client_presence: { antigravity: 'present', claude: 'missing', codex: 'missing', cursor: 'missing' },
      },
    ],
    rules: [
      { id: 'agents-md', name: 'AGENTS.md (Universal / AGY / Codex)', rel_path: 'AGENTS.md', dialect: 'markdown', exists: true, status: 'present', hash: 'b82c41e09a7f3120', bytes: 3840, preview: '# Workspace Collaboration Preferences\n\n- Prefer zero-dep adaptations of maintained MIT/Apache-2.0 repos.\n- Always isolate parallel edits in Git worktrees.' },
      { id: 'claude-md', name: 'CLAUDE.md (Claude Code)', rel_path: 'CLAUDE.md', dialect: 'markdown', exists: true, status: 'drifted', hash: '5190fe124a8c7711', bytes: 2910, preview: '# Claude Code Guidelines\n\n- Run `node --test` before finishing.\n- Missing latest Merge Queue rules.' },
      { id: 'gemini-md', name: 'GEMINI.md (Gemini CLI / AGY)', rel_path: 'GEMINI.md', dialect: 'markdown', exists: false, status: 'missing', hash: null, bytes: 0, preview: '' },
      { id: 'cursor-rules', name: '.cursor/rules/project.mdc (Cursor)', rel_path: '.cursor/rules/project.mdc', dialect: 'mdc', exists: false, status: 'missing', hash: null, bytes: 0, preview: '' },
    ],
    canonical_rule_id: 'agents-md',
    summary: { skills_total: 3, clients_detected: 3, skill_synced_pairs: 6, skill_drift_count: 1, rules_detected: 2, rules_drifted: 1 },
  };
}

export function createSkillsStudio({ $, $$, esc, t, state, apiGet, apiPost, toast }, sState) {

  async function loadSkillsHub({ quiet = false } = {}) {
    try {
      if (state.demo) {
        sState.skills = sState.skills || buildDemoSkillsHub();
      } else {
        const dir = ($('#skProjectDir')?.value || '').trim();
        const q = dir ? `?project_dir=${encodeURIComponent(dir)}` : '';
        sState.skills = await apiGet(`/api/skills-hub${q}`);
      }
      renderSkillsHub();
    } catch (err) {
      if (!quiet) toast(String(err.message || err), 'error');
    }
  }

  function renderSkillsHub() {
    const snap = sState.skills;
    if (!snap) return;
    const sum = snap.summary || {};
    const navBadge = $('#navSkillsCount');
    if (navBadge) navBadge.textContent = String(sum.skills_total || 0);

    const kpiRow = $('#skillsKpiRow');
    if (kpiRow) {
      kpiRow.innerHTML = `
        <div class="studio-kpi"><span class="studio-kpi-label">${esc(t('skills.kpiSkills'))}</span><span class="studio-kpi-val">${sum.skills_total || 0}</span></div>
        <div class="studio-kpi"><span class="studio-kpi-label">${esc(t('skills.kpiClients'))}</span><span class="studio-kpi-val">${sum.clients_detected || 0} / ${(snap.clients || []).length}</span></div>
        <div class="studio-kpi ${sum.skill_drift_count ? 'warn' : 'ok'}"><span class="studio-kpi-label">${esc(t('skills.kpiDrift'))}</span><span class="studio-kpi-val">${sum.skill_drift_count || 0}</span></div>
        <div class="studio-kpi accent"><span class="studio-kpi-label">${esc(t('skills.kpiRules'))}</span><span class="studio-kpi-val">${sum.rules_detected || 0} / ${(snap.rules || []).length}</span></div>`;
    }

    const wrap = $('#skillsMatrixWrap');
    if (wrap) {
      const skills = snap.skills || [];
      const clients = snap.clients || [];
      if (!skills.length) {
        wrap.innerHTML = `<div class="mini-empty">${esc(t('skills.empty'))}</div>`;
      } else {
        const hdrs = clients.map((c) => `<th>${esc(c.name)}</th>`).join('');
        const rows = skills.map((sk) => {
          const cells = clients.map((c) => {
            const st = sk.client_presence?.[c.id] || 'missing';
            const cls = st === 'present' ? 'ok' : (st === 'drifted' ? 'warn' : 'subtle');
            const lbl = st === 'present' ? '● synced' : (st === 'drifted' ? '▲ drifted' : '○ missing');
            return `<td><span class="pill ${cls}">${lbl}</span></td>`;
          }).join('');
          return `<tr>
            <td>
              <div class="cell-primary"><strong>${esc(sk.name)}</strong> <span class="pill subtle">${sk.files_count} file(s)</span></div>
              <div class="cell-sub">${esc(sk.description || '—')}</div>
            </td>
            ${cells}
            <td class="cell-actions">
              <button type="button" class="btn ghost sm" data-skill-sync="${esc(sk.name)}::${esc(sk.canonical_client)}">${esc(t('skills.syncBtn'))}</button>
            </td>
          </tr>`;
        }).join('');
        wrap.innerHTML = `<table><thead><tr><th>Skill (SKILL.md)</th>${hdrs}<th>Sync</th></tr></thead><tbody>${rows}</tbody></table>`;
      }
    }

    const rulesBox = $('#rulesGrid');
    if (rulesBox) {
      rulesBox.innerHTML = (snap.rules || []).map((r) => {
        const cls = r.status === 'present' ? 'ok' : (r.status === 'drifted' ? 'warn' : 'subtle');
        return `<article class="rule-card">
          <div class="rule-top">
            <div>
              <strong>${esc(r.rel_path)}</strong>
              <span class="pill subtle">${esc(r.dialect)}</span>
            </div>
            <span class="pill ${cls}">${esc(r.status)}</span>
          </div>
          <div class="meta">${esc(r.name)} ${r.exists ? `| ${Math.max(1, Math.round(r.bytes / 1024))} KB` : ''}</div>
          <pre class="rule-preview">${esc(r.preview || '(not present in this project)')}</pre>
          <div class="rule-foot">
            ${r.exists ? `<button type="button" class="btn ghost sm" data-rule-sync="${esc(r.id)}">${esc(t('skills.ruleSyncFrom'))}</button>` : `<span class="meta">Sync from an existing canonical rule</span>`}
          </div>
        </article>`;
      }).join('');
    }
  }

  async function previewSkillOrRuleSync(kind, params) {
    const panel = $('#skillsSyncPanel');
    const titleEl = $('#skillsSyncTitle');
    const subEl = $('#skillsSyncSub');
    const metaEl = $('#skillsSyncMeta');
    const diffEl = $('#skillsSyncDiff');
    try {
      let res;
      if (state.demo) {
        const label = kind === 'skill' ? `skill/${params.skill_name}` : params.source_rule_id;
        res = {
          mode: 'dry_run',
          applied: false,
          plans: [
            {
              target_name: kind === 'skill' ? 'Codex + Claude Code' : 'CLAUDE.md + GEMINI.md',
              backup_basename: `${label}.bak.2026-11-27T06-30-00Z`,
              changed_lines: 6,
              diff_preview: `--- target (current)\n+++ target (proposed from ${label})\n- # Old instructions\n+ # Canonical instructions synced by CollabHub v1.5\n+ - Always run isolated worktree verification gates.`,
            },
          ],
        };
      } else if (kind === 'skill') {
        res = await apiPost('/api/skills-hub/sync-skill', { ...params, confirmed: false });
      } else {
        res = await apiPost('/api/skills-hub/sync-rule', { ...params, confirmed: false });
      }
      sState.skillsSyncPending = { kind, params };
      if (panel) panel.hidden = false;
      if (titleEl) titleEl.textContent = kind === 'skill' ? `Dry-Run Skill Sync | ${params.skill_name}` : `Dry-Run Rule Sync | ${params.source_rule_id}`;
      if (subEl) subEl.textContent = `${(res.plans || []).length} target(s) prepared | automatic .bak backup before overwrite`;
      if (metaEl) {
        metaEl.innerHTML = (res.plans || []).map((p) =>
          `<span class="pill demo">${esc(p.target_name || p.rel_path || p.target_client)} (${p.changed_lines} Δ lines${p.backup_basename ? ` | ${p.backup_basename}` : ''})</span>`,
        ).join(' ');
      }
      if (diffEl) {
        renderPlainDiff(diffEl, (res.plans || []).map((p) => p.diff_preview).join('\n\n'));
      }
      panel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      toast(String(err.message || err), 'error');
    }
  }

  async function confirmSkillOrRuleSync() {
    const pending = sState.skillsSyncPending;
    if (!pending) return;
    try {
      if (state.demo) {
        toast('Demo preview: simulated .bak-backed sync (no host files modified).', 'success');
        if ($('#skillsSyncPanel')) $('#skillsSyncPanel').hidden = true;
        return;
      }
      if (pending.kind === 'skill') {
        await apiPost('/api/skills-hub/sync-skill', { ...pending.params, confirmed: true });
      } else {
        await apiPost('/api/skills-hub/sync-rule', { ...pending.params, confirmed: true });
      }
      toast('Synced successfully with automatic .bak backups.', 'success');
      if ($('#skillsSyncPanel')) $('#skillsSyncPanel').hidden = true;
      await loadSkillsHub({ quiet: true });
    } catch (err) {
      toast(String(err.message || err), 'error');
    }
  }

  function bindEvents() {
    $('#btnSkillsRefresh')?.addEventListener('click', () => loadSkillsHub());
    bindStudioTabs({ $, $$ }, {
      selector: '#skillsStudioTabs .tab-btn', datasetKey: 'skTab', panePrefix: '#sk-pane-', tabs: ['skills', 'rules'],
    });
    $('#btnCloseSkillsSync')?.addEventListener('click', () => { if ($('#skillsSyncPanel')) $('#skillsSyncPanel').hidden = true; });
    $('#btnConfirmSkillsSync')?.addEventListener('click', confirmSkillOrRuleSync);
  }

  function handleClick(el) {
    const skSync = el.closest('[data-skill-sync]');
    if (skSync) {
      return (async () => {
        const [skillName, sourceClient] = skSync.getAttribute('data-skill-sync').split('::');
        await previewSkillOrRuleSync('skill', { skill_name: skillName, source_client: sourceClient });
        return;
      })();
    }

    const ruleSync = el.closest('[data-rule-sync]');
    if (ruleSync) {
      return (async () => {
        const sourceRuleId = ruleSync.getAttribute('data-rule-sync');
        const projectDir = ($('#skProjectDir')?.value || '').trim() || undefined;
        await previewSkillOrRuleSync('rule', { source_rule_id: sourceRuleId, project_dir: projectDir });
        return;
      })();
    }

    return null;
  }

  return { loadSkillsHub, renderSkillsHub, bindEvents, handleClick };
}
