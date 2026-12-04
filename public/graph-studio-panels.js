function renderGraphMap({ cov, distilledText, esc, gState, renderBlastPanel, renderDualGraphSvg, renderInspector, stuck, t }) {
  return `
        <div class="stuck-banner ${stuck.stuck ? 'err' : 'ok'}">
          <strong>${stuck.stuck ? `⚠ Stuck-Loop Radar: ${stuck.count} loop pattern(s) active` : esc(t('graph.stuckOk'))}</strong>
          ${stuck.stuck ? `<span class="meta">${stuck.patterns.slice(0, 2).map((p) => esc(p.summary)).join(' | ')}</span>` : ''}
        </div>
        <div class="panel-tools" style="margin-bottom:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <input type="text" id="grScanDir" class="compact-input" list="wsProjects" placeholder="Workspace / project dir…" style="min-width:240px" />
          <button type="button" class="btn primary sm" id="btnGrScan">${esc(t('graph.scanBtn'))}</button>
          <button type="button" class="btn ghost sm" id="btnGrDistill">${esc(t('graph.distillBtn'))}</button>
          <button type="button" class="btn ghost sm" id="btnGrRefresh">${esc(t('graph.refreshBtn'))}</button>
          ${gState.missions.length ? `<select id="grMissionSelect" class="compact-input">${gState.missions.map((m) => `<option value="${esc(m.mission_id)}" ${m.mission_id === gState.mission_id ? 'selected' : ''}>${esc(m.mission_id)} (${esc(m.project)})</option>`).join('')}</select>` : ''}
        </div>
        <div class="coverage-bar-wrap" style="margin-bottom:10px">
          <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
            <span>Coverage: <strong>${esc(String(cov.coverage_pct || 0))}%</strong></span>
            <span class="meta">covered ${cov.covered_assets || 0} | flagged ${cov.flagged_assets || 0} | in_progress ${cov.in_progress_assets || 0} | unexplored ${cov.unexplored_assets || 0}</span>
          </div>
          <div class="coverage-bar"><div class="coverage-bar-fill" style="width:${Math.min(100, Number(cov.coverage_pct) || 0)}%"></div></div>
        </div>
        ${renderDualGraphSvg()}
        ${renderInspector()}
        ${renderBlastPanel()}
        ${gState.rank_assets?.length ? `
          <div class="wt-card" style="margin-top:10px">
            <h4 style="margin:0 0 8px">${esc(t('graph.rankTitle'))}</h4>
            <div class="list">
              ${gState.rank_assets.slice(0, 6).map((ra) => `
                <div class="brake-row">
                  <div>
                    <strong>[${esc(ra.kind)}] ${esc(ra.ref_path || ra.name)}</strong>
                    <div class="meta mono">rank=${esc(String(ra.rank_score))} | in=${ra.in_degree} | out=${ra.out_degree}${ra.exports?.length ? ` | exports: ${esc(ra.exports.slice(0, 4).join(', '))}` : ''}</div>
                  </div>
                  <button type="button" class="btn ghost sm" data-gr-blast="${esc(ra.asset_id)}">Blast Radius</button>
                </div>`).join('')}
            </div>
          </div>` : ''}
        ${distilledText ? `<pre class="code-box" style="margin-top:10px">${esc(distilledText)}</pre>` : ''}`;
}

function renderGraphFrontier({ esc, gState, t }) {
  const intents = gState.nodes.filter((n) => n.kind === 'intent');
  const findings = gState.nodes.filter((n) => n.kind !== 'intent');
  return `
        <div class="grid-2">
          <div class="wt-card">
            <h3 style="margin:0 0 8px">${esc(t('graph.addNodeTitle'))}</h3>
            <div class="field-row">
              <select id="grNodeKind">
                <option value="intent">intent</option>
                <option value="goal">goal</option>
                <option value="fact">fact</option>
                <option value="hint">hint</option>
                <option value="finding">finding (hypothesis)</option>
              </select>
              <input type="text" id="grNodeTitle" placeholder="Node title / tactical intent…" class="grow" />
            </div>
            <div class="field-row" style="margin-top:6px">
              <input type="text" id="grNodeDetail" placeholder="Detail / invariant to check…" class="grow" />
              <button type="button" class="btn primary sm" id="btnGrAddNode">+ Add Node</button>
            </div>
            <div class="list" style="margin-top:12px">
              ${intents.length ? intents.map((it) => `
                <div class="brake-row">
                  <div>
                    <strong>${esc(it.title)}</strong>
                    <div class="meta mono">${esc(it.node_id)} | status=${esc(it.status)}${it.owner_agent ? ` | owner=${esc(it.owner_agent)}` : ''}</div>
                  </div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    ${it.status === 'open' ? `<button type="button" class="btn ghost sm" data-gr-claim="${esc(it.node_id)}">Claim</button>` : ''}
                    ${it.status !== 'completed' ? `<button type="button" class="btn cyan sm" data-gr-complete="${esc(it.node_id)}">Complete</button>` : '<span class="pill ok">completed</span>'}
                  </div>
                </div>`).join('') : '<div class="meta">No intents yet — add one above or run dual-graph-mission playbook.</div>'}
            </div>
          </div>

          <div class="wt-card">
            <h3 style="margin:0 0 8px">${esc(t('graph.addReceiptTitle'))}</h3>
            <div class="field-row">
              <select id="grRcpKind">
                <option value="test_run">test_run</option>
                <option value="command_output">command_output</option>
                <option value="git_diff">git_diff</option>
                <option value="file_excerpt">file_excerpt</option>
                <option value="artifact_ref">artifact_ref</option>
              </select>
              <input type="text" id="grRcpSummary" placeholder="Proof summary…" class="grow" />
            </div>
            <div class="field-row" style="margin-top:6px">
              <input type="text" id="grRcpPayload" placeholder="Command output / test log (auto secret-redacted)…" class="grow" />
              <button type="button" class="btn primary sm" id="btnGrAddReceipt">+ Record Receipt</button>
            </div>
            <div class="list" style="margin-top:12px">
              ${findings.map((fn) => {
                const compatRcp = gState.receipts.filter((r) => (
                  (!fn.project || fn.project === '*' || !r.project || r.project === '*' || r.project.toLowerCase() === fn.project.toLowerCase())
                  && (!fn.mission_id || !r.mission_id || r.mission_id === fn.mission_id)
                  && (!r.node_id || r.node_id === fn.node_id)
                ));
                return `
                <div class="brake-row">
                  <div>
                    <strong>[${esc(fn.kind)}] ${esc(fn.title)}</strong>
                    <div class="meta mono">${esc(fn.node_id)} | ${esc(fn.status)}${fn.verified_receipt_id ? ` | receipt=${esc(fn.verified_receipt_id)}` : ''}</div>
                  </div>
                  ${fn.kind === 'finding' && fn.status !== 'verified' && compatRcp.length
                    ? `<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                        <select class="compact-input" data-gr-rcp-select="${esc(fn.node_id)}" aria-label="Evidence receipt for finding">
                          ${compatRcp.map((r) => `<option value="${esc(r.receipt_id)}">${esc(r.receipt_id)} | ${esc(r.kind)} | ${esc(String(r.summary || '').slice(0, 36))}</option>`).join('')}
                        </select>
                        <button type="button" class="btn ok sm" data-gr-verify="${esc(fn.node_id)}" data-gr-rcp="${esc(compatRcp[0].receipt_id)}">Verify</button>
                      </div>`
                    : `<span class="pill ${fn.status === 'verified' || fn.status === 'achieved' ? 'ok' : 'subtle'}">${esc(fn.status)}</span>`}
                </div>`;
              }).join('')}
              ${gState.receipts.slice(0, 6).map((r) => `
                <div class="receipt-chip">
                  <strong>${esc(r.summary)}</strong>
                  <div class="meta mono">${esc(r.receipt_id)} | ${esc(r.kind)} | sha256:${esc(String(r.payload_sha256 || '').slice(0, 12))}</div>
                </div>`).join('')}
            </div>
          </div>
        </div>`;
}

function renderGraphGates({ esc, gState, t }) {
  return `
        <div class="grid-2">
          <div class="wt-card">
            <h3 style="margin:0 0 8px">${esc(t('graph.pendingQueue'))}</h3>
            <div class="list">
              ${gState.approvals.length ? gState.approvals.map((ap) => `
                <div class="approval-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                    <strong>${esc(ap.summary)}</strong>
                    <span class="pill ${ap.status === 'pending' ? 'err' : (ap.status === 'approved' || ap.status === 'consumed' ? 'ok' : 'subtle')}">${esc(ap.status)} | ${esc(ap.risk_level)}</span>
                  </div>
                  <div class="meta mono" style="margin:4px 0">${esc(ap.approval_id)} | ${esc(ap.action_type)} | sha256:${esc(String(ap.payload_sha256 || '').slice(0, 12))}</div>
                  ${ap.status === 'pending' ? `
                    <div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap">
                      ${ap.can_resume ? `<button type="button" class="btn cyan sm" data-gr-resume="${esc(ap.approval_id)}">Approve &amp; Resume</button>` : ''}
                      <button type="button" class="btn primary sm" data-gr-decide="approve:${esc(ap.approval_id)}">Approve</button>
                      <button type="button" class="btn ghost sm" data-gr-decide="reject:${esc(ap.approval_id)}">Reject</button>
                    </div>` : (ap.status === 'approved' && ap.can_resume ? `
                    <div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap">
                      <button type="button" class="btn cyan sm" data-gr-resume-approved="${esc(ap.approval_id)}">Resume Approved</button>
                    </div>` : '')}
                </div>`).join('') : '<div class="meta">No approval requests recorded.</div>'}
            </div>
          </div>

          <div class="wt-card">
            <h3 style="margin:0 0 8px">${esc(t('graph.addBrakeTitle'))}</h3>
            <div class="field-row">
              <input type="text" id="grBrkName" placeholder="Brake rule name…" class="grow" />
              <select id="grBrkKind">
                <option value="risk_gate">risk_gate</option>
                <option value="scope_deny">scope_deny</option>
                <option value="scope_allow">scope_allow</option>
                <option value="fanout_brake">fanout_brake</option>
                <option value="retry_brake">retry_brake</option>
                <option value="stuck_brake">stuck_brake</option>
              </select>
            </div>
            <div class="field-row" style="margin-top:6px">
              <input type="text" id="grBrkPattern" placeholder="Target pattern (e.g. *db.mjs* or *)" value="*" class="grow" />
              <input type="number" id="grBrkThreshold" placeholder="Threshold (fanout/retry/stuck)" min="1" max="500" style="width:165px" />
              <select id="grBrkEffect">
                <option value="require_approval">require_approval</option>
                <option value="deny">deny</option>
                <option value="allow">allow</option>
              </select>
              <button type="button" class="btn primary sm" id="btnGrSaveBrake">+ Save Brake</button>
            </div>
            <h4 style="margin:12px 0 6px">${esc(t('graph.brakesList'))}</h4>
            <div class="list">
              ${gState.brakes.length ? gState.brakes.map((b) => `
                <div class="brake-row">
                  <div>
                    <strong>${esc(b.name)}</strong> <span class="pill subtle">${esc(b.kind)} → ${esc(b.effect)}</span>
                    <div class="meta mono">${esc(b.brake_id)} | pattern="${esc(b.target_pattern)}"${b.threshold ? ` | threshold=${b.threshold}` : ''}</div>
                  </div>
                  <button type="button" class="btn ghost sm" data-gr-del-brake="${esc(b.brake_id)}">Delete</button>
                </div>`).join('') : '<div class="meta">No execution brakes configured (all dispatches open by default).</div>'}
            </div>
          </div>
        </div>`;
}

const panels = {
  map: renderGraphMap,
  frontier: renderGraphFrontier,
  gates: renderGraphGates,
};

export function renderGraphPanel(tab, context) {
  const key = Object.hasOwn(panels, tab) ? tab : "gates";
  return panels[key](context);
}
