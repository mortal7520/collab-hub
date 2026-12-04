function renderOpsRooms({ esc, opsState }) {
  return `
        <div class="field-row" style="margin-bottom:10px">
          <input class="input" id="opsRoomName" placeholder="Room name (e.g. auth-refactor)" />
          <input class="input grow" id="opsRoomGoal" placeholder="Shared goal across agents…" />
          <button type="button" class="btn primary sm" id="btnOpsCreateRoom">+ Create Room</button>
          <button type="button" class="btn ghost sm" id="btnOpsSweepLeases">Sweep Expired Leases</button>
        </div>
        <div class="list">${opsState.rooms.map((r) => `
          <div class="wt-card">
            <div class="panel-head" style="margin-bottom:6px">
              <div><strong class="mono">${esc(r.name)}</strong> <span class="pill ok">${esc(String(r.active_claims || 0))} claims</span></div>
              <span class="meta">${esc(r.goal || '')}</span>
            </div>
            <div class="field-row">
              <input class="input" data-claim-glob="${esc(r.room_id || r.name)}" placeholder="Path glob (e.g. src/auth/**)" />
              <input class="input" data-claim-agent="${esc(r.room_id || r.name)}" placeholder="Owner agent (e.g. codex)" />
              <button type="button" class="btn sm" data-claim-room="${esc(r.room_id || r.name)}">Claim Lease</button>
            </div>
          </div>
        `).join('') || '<div class="meta">No Shared Rooms yet. Create one to isolate concurrent multi-agent edits via file leases + agent inboxes.</div>'}</div>`;
}

function renderOpsConsensus({ esc, opsState }) {
  return `
        <div class="field-row" style="margin-bottom:10px">
          <input class="input grow" id="opsConTopic" placeholder="Decision topic (e.g. Ship v3.3 quality & arch gate default?)" />
          <input class="input" id="opsConMembers" value="agy,codex,claude" />
          <button type="button" class="btn primary sm" id="btnOpsConCreate">+ Start Consensus Round</button>
        </div>
        <div class="list">${opsState.consensus.map((c) => `
          <div class="wt-card">
            <div class="panel-head" style="margin-bottom:6px">
              <strong>${esc(c.topic)}</strong>
              <div>
                <span class="pill ${c.verdict?.decision === 'approve' ? 'ok' : 'demo'}">${esc(c.verdict?.decision || c.status)}</span>
                <button type="button" class="btn ghost sm" data-con-synth="${esc(c.round_id)}">Synthesize</button>
              </div>
            </div>
            <div class="meta">${(c.votes || []).map((v) => `${esc(v.member)}:${esc(v.stance)}`).join(' | ') || 'No votes cast yet.'}</div>
          </div>
        `).join('') || '<div class="meta">No consensus rounds yet.</div>'}</div>`;
}

function renderOpsArtifacts({ esc, opsState }) {
  return `
        <div class="field-row" style="margin-bottom:10px">
          <input class="input grow" id="opsArtName" placeholder="Artifact filename (e.g. audit-summary.md)" />
          <input class="input grow" id="opsArtBody" placeholder="Content (auto-redacts inline secrets)…" />
          <button type="button" class="btn primary sm" id="btnOpsArtPut">Save Artifact</button>
          <button type="button" class="btn cyan sm" id="btnOpsHandoff">Build Handoff Pack</button>
        </div>
        ${opsState.handoffText ? `<pre class="code-box" style="margin-bottom:10px">${esc(opsState.handoffText)}</pre>` : ''}
        <div class="list">${opsState.artifacts.map((a) => `
          <div class="wt-card"><strong class="mono">${esc(a.name)}</strong> <span class="pill">${esc(a.author || 'hub')}</span> <span class="meta">${esc(String(a.bytes || a.content?.length || 0))} B</span></div>
        `).join('') || '<div class="meta">Artifact Vault is empty.</div>'}</div>`;
}

function renderOpsBudgets({ esc, fmtTok, opsState }) {
  const ev = opsState.budgets.evaluation;
  return `
        <div class="field-row" style="margin-bottom:10px">
          <span class="pill ${ev?.action === 'block' ? 'err' : 'ok'}">24h Guardrail: ${esc(ev?.action || 'allow')}</span>
          <span class="meta mono">calls=${esc(String(ev?.usage?.global_calls_24h ?? 0))} | tokens=${esc(fmtTok(ev?.usage?.global_tokens_24h ?? 0))}</span>
        </div>
        <div class="grid-2">
          <div>
            <h3 style="margin-bottom:6px">Budget Policies</h3>
            <div class="list">${(opsState.budgets.policies || []).map((p) => `
              <div class="wt-card"><strong class="mono">${esc(p.scope_type)}:${esc(p.scope_id)}</strong> <span class="pill warn">${esc(p.on_exceed)}</span> <span class="meta">${esc(fmtTok(p.daily_token_limit || 0))} tok / ${esc(String(p.daily_call_limit || '∞'))} calls</span></div>
            `).join('') || '<div class="meta">No budget policies configured.</div>'}</div>
          </div>
          <div>
            <h3 style="margin-bottom:6px">Safe Triggers</h3>
            <div class="list">${opsState.triggers.map((tr) => `
              <div class="wt-card">
                <div class="panel-head" style="margin-bottom:4px">
                  <strong>${esc(tr.name)}</strong>
                  <button type="button" class="btn sm cyan" data-run-trg="${esc(tr.trigger_id)}">Run</button>
                </div>
                <div class="meta mono">${esc(tr.action)} | every ${esc(String(tr.interval_sec || '-'))}s</div>
              </div>
            `).join('') || '<div class="meta">No periodic triggers configured.</div>'}</div>
          </div>
        </div>`;
}

function renderOpsWebhooks({ esc, opsState }) {
  return `
        <div class="field-row" style="margin-bottom:10px">
          <input class="input" id="opsWhkName" placeholder="Webhook name (e.g. Slack Ops)" />
          <select class="input" id="opsWhkFormat">
            <option value="slack">Slack</option>
            <option value="discord">Discord</option>
            <option value="feishu">Feishu / Lark</option>
            <option value="dingtalk">DingTalk</option>
            <option value="telegram">Telegram</option>
            <option value="generic">Generic HMAC JSON</option>
          </select>
          <input class="input grow" id="opsWhkUrl" placeholder="https://hooks.slack.com/services/... (SSRF-guarded)" />
          <input class="input" id="opsWhkSecretEnv" placeholder="Optional *_SECRET env var" />
          <button type="button" class="btn primary sm" id="btnOpsWhkSave">+ Save Webhook</button>
        </div>
        <div class="list">${opsState.webhooks.map((w) => `
          <div class="wt-card">
            <div class="panel-head" style="margin-bottom:4px">
              <div><strong>${esc(w.name)}</strong> <span class="pill ok">${esc(w.format)}</span> <span class="meta mono">${esc((w.events || []).join(','))}</span></div>
              <div class="panel-tools">
                <button type="button" class="btn sm cyan" data-test-whk="${esc(w.webhook_id)}">Send Test</button>
                <button type="button" class="btn ghost sm" data-del-whk="${esc(w.webhook_id)}">Delete</button>
              </div>
            </div>
            <div class="meta mono">${esc(w.url)} | deliveries=${esc(String(w.delivery_count || 0))} ${w.last_status ? `| HTTP ${w.last_status}` : ''}</div>
          </div>
        `).join('') || '<div class="meta">No outbound webhooks registered yet.</div>'}</div>`;
}

function renderOpsSetup({ esc, opsState }) {
  const detected = opsState.setupPlan?.detected_clients || [];
  const auto = opsState.autostart;
  const httpCfg = JSON.stringify({ mcpServers: { 'collab-hub': { url: 'http://127.0.0.1:5290/mcp?profile=cockpit' } } }, null, 2);
  return `
        <div class="grid-2" style="margin-bottom:12px">
          <div class="wt-card">
            <h3 style="margin-bottom:6px">1-Command Onboarding &amp; Always-On Resident Mode</h3>
            <p class="meta" style="margin-bottom:8px">Auto-detects 14 mainstream clients, installs zero-secret MCP entry (with <code>.bak</code> backup), Claude Code <code>statusLine</code> HUD, OS autostart, and floating dock.</p>
            <pre class="code-box">collab-hub setup --profile cockpit --confirm
collab-hub cockpit --dock
collab-hub autostart install --confirm</pre>
            <div class="panel-tools" style="margin-top:8px">
              <button type="button" class="btn primary sm" id="btnOpsApplySetup">Run Guided Setup Now (.bak)</button>
              <button type="button" class="btn cyan sm" id="btnOpsDockNow">Pop-out Floating HUD</button>
              <span class="pill ${auto?.installed ? 'ok' : 'demo'}">Autostart: ${auto?.installed ? `${esc(auto.manager)} active` : 'ready'}</span>
            </div>
          </div>
          <div class="wt-card">
            <h3 style="margin-bottom:6px">Streamable HTTP <code>/mcp</code> &amp; Context Profiles</h3>
            <p class="meta" style="margin-bottom:8px">Choose <code>core</code> (16 tools), <code>cockpit</code> (36 tools), or <code>full</code> (57 tools) to match any context budget.</p>
            <pre class="code-box">${esc(httpCfg)}</pre>
          </div>
        </div>
        <div class="roster-grid">${detected.map((c) => `
          <div class="wt-card" style="padding:8px 10px">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
              <strong>${esc(c.name || c.id)}</strong>
              <span class="pill ${c.exists ? 'ok' : 'subtle'}">${c.exists ? `detected (${c.server_count ?? 0})` : 'ready'}</span>
            </div>
          </div>
        `).join('')}</div>`;
}

function renderOpsRouter({ esc, opsState }) {
  const ides = opsState.pluginPlan?.ides || [];
  const rr = opsState.routeResult;
  const wo = opsState.workOrderResult;
  const savedPrompt = opsState.routePrompt ?? 'Security audit of SSRF and /mcp origin checks';
  const savedStrategy = opsState.routeStrategy || 'balanced';
  return `
        <div class="grid-2" style="margin-bottom:12px">
          <div class="wt-card">
            <h3 style="margin-bottom:6px">Model-Strength Smart Router Simulator</h3>
            <p class="meta" style="margin-bottom:8px">Routes each task to the strongest available agent &amp; model (inspired by RouteLLM + LiteLLM Router).</p>
            <div class="field-row" style="margin-bottom:8px">
              <input type="text" class="input grow" id="opsRoutePrompt" aria-label="Smart router task prompt" placeholder="e.g. Security audit of SSRF / Write bilingual docs / Fix Docker Linux CI" value="${esc(savedPrompt)}" />
              <select class="input" id="opsRouteStrategy" aria-label="Routing strategy" style="max-width:120px">
                <option value="balanced" ${savedStrategy === 'balanced' ? 'selected' : ''}>balanced</option>
                <option value="quality" ${savedStrategy === 'quality' ? 'selected' : ''}>quality</option>
                <option value="cost" ${savedStrategy === 'cost' ? 'selected' : ''}>cost</option>
                <option value="speed" ${savedStrategy === 'speed' ? 'selected' : ''}>speed</option>
              </select>
              <button type="button" class="btn primary sm" id="btnOpsRouteTest">Recommend Agent</button>
              <button type="button" class="btn cyan sm" id="btnOpsWorkOrder">Build Work-Order Blueprint</button>
            </div>
            ${rr?.recommended ? `
              <div class="wt-card" style="border-color:var(--accent-border)">
                <div class="panel-head" style="margin-bottom:4px">
                  <strong>Recommended: ${esc(rr.recommended.name)} <span class="pill ok">${esc(rr.recommended.model_tier || 'flagship')}</span></strong>
                  <span class="mono">score ${esc(String(rr.recommended.score))}</span>
                </div>
                <div class="meta mono">${esc(rr.task_classification?.category || '')} (${esc(rr.task_classification?.complexity || '')}) | ${(rr.recommended.routing_reasons || []).map(esc).join(' | ')}</div>
              </div>` : '<div class="meta">Enter any English or Chinese task above to inspect why CollabHub routes it to a specific agent/model.</div>'}
            ${wo?.work_items ? `
              <div class="wt-card" style="margin-top:8px;border-color:var(--border)">
                <div class="panel-head" style="margin-bottom:4px">
                  <strong>Work-Order Blueprint (${esc(String(wo.summary?.activated_items || wo.work_items.length))} items | saved ${esc(String(wo.summary?.saved_unneeded_lanes ?? 0))} unneeded lanes)</strong>
                  <span class="pill cyan mono">${esc(wo.spec_contract?.schema || 'spec-kit/v1')}</span>
                </div>
                <div class="meta mono" style="margin-bottom:6px">prefix ${esc(String(wo.shared_cache_prefix_sha256 || '').slice(0, 12))} | waves ${(wo.spec_contract?.execution_waves || []).length}</div>
                <div class="list">${wo.work_items.map((w) => `
                  <div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0;border-top:1px solid var(--border)">
                    <span><strong>${esc(w.lane)}/${esc(w.sub_lane)}</strong> (${esc(w.isolation_mode)})</span>
                    <span class="mono meta">${esc(w.primary_member || 'none')} vs ${esc(w.adversarial_reviewer || 'peer')}</span>
                  </div>
                `).join('')}</div>
              </div>` : ''}
          </div>
          <div class="wt-card">
            <div class="panel-head" style="margin-bottom:6px">
              <div><h3>Sticky Native Host Plugins (VS Code / Cursor / Windsurf / AGY / Kiro)</h3><p class="meta">Zero-dep Activity Bar Webview + bottom StatusBar HUD + tmux / Zsh / PowerShell scripts.</p></div>
              <button type="button" class="btn cyan sm" id="btnOpsInstallPlugins">Install IDE Plugins</button>
            </div>
            <div class="list" style="margin-bottom:8px">${ides.map((ide) => `
              <div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;border-bottom:1px solid var(--border)">
                <strong>${esc(ide.name)}</strong>
                <span class="pill ${ide.already_installed ? 'ok' : (ide.detected ? 'demo' : 'subtle')}">${ide.already_installed ? 'installed' : (ide.detected ? 'detected' : 'not found')}</span>
              </div>
            `).join('')}</div>
            <pre class="code-box">collab-hub install-plugins --confirm
collab-hub cockpit --dock --pin
collab-hub cockpit --split
# Chrome/Edge Shadow DOM Companion: load unpacked extensions/collab-hub-browser/</pre>
          </div>
        </div>
        <div class="wt-card" style="margin-bottom:12px">
          <div class="panel-head" style="margin-bottom:6px">
            <div>
              <h3>Deliverable Quality &amp; Anti-Slop Gate</h3>
              <p class="meta">Deterministic 4-dimension check across code completeness, UI craft, copy humanizer, and DESIGN.md / SPEC.md contracts.</p>
            </div>
          </div>
          <div class="field-row" style="margin-bottom:8px">
            <input type="text" class="input grow" id="opsQualityDir" aria-label="Target project directory" placeholder="Optional project dir inside workspace (e.g. D:/workspace/my-app)" value="${esc(opsState.qualityDir || '')}" />
            <select class="input" id="opsQualityPreset" aria-label="DESIGN.md preset" style="max-width:170px">
              <option value="precision-obsidian" ${(opsState.qualityPreset || 'precision-obsidian') === 'precision-obsidian' ? 'selected' : ''}>precision-obsidian</option>
              <option value="editorial-broadsheet" ${opsState.qualityPreset === 'editorial-broadsheet' ? 'selected' : ''}>editorial-broadsheet</option>
              <option value="swiss-grid" ${opsState.qualityPreset === 'swiss-grid' ? 'selected' : ''}>swiss-grid</option>
              <option value="warm-craft" ${opsState.qualityPreset === 'warm-craft' ? 'selected' : ''}>warm-craft</option>
            </select>
            <button type="button" class="btn primary sm" id="btnOpsQualityAudit">Run Quality Audit</button>
            <button type="button" class="btn cyan sm" id="btnOpsPreviewDesign">Preview DESIGN.md</button>
            <button type="button" class="btn sm" id="btnOpsPreviewSpec">Preview SPEC.md</button>
            <button type="button" class="btn sm" id="btnOpsArchHealth">Arch Health</button>
          </div>
          ${opsState.qualityResult ? `
            <div class="panel-head" style="margin-bottom:4px">
              <strong>${esc(opsState.qualityResult.project || 'workspace')} | ${esc(String(opsState.qualityResult.score))}/100 (Grade ${esc(opsState.qualityResult.grade || 'A')})</strong>
              <span class="pill ${opsState.qualityResult.verdict === 'pass' ? 'ok' : 'demo'}">${esc(opsState.qualityResult.verdict)}</span>
            </div>
            <div class="meta mono" style="margin-bottom:4px">${esc(opsState.qualityResult.summary || '')}</div>
            ${opsState.qualityResult.dimensions ? `<div class="meta" style="margin-bottom:6px">
              <span class="pill subtle">Engineering: ${esc(String(opsState.qualityResult.dimensions.engineering_completeness?.score ?? 100))}</span>
              <span class="pill subtle">UI Anti-Slop: ${esc(String(opsState.qualityResult.dimensions.ui_anti_slop?.score ?? 100))}</span>
              <span class="pill subtle">Copy Humanizer: ${esc(String(opsState.qualityResult.dimensions.copy_humanizer?.score ?? 100))}</span>
            </div>` : ''}
            ${Array.isArray(opsState.qualityResult.findings) && opsState.qualityResult.findings.length ? `<div class="list">${opsState.qualityResult.findings.slice(0, 5).map((f) => `
              <div class="meta mono" style="padding:2px 0;border-top:1px solid var(--border)">[${esc(f.severity)}] ${esc(f.file)}:${esc(String(f.line))} (${esc(f.rule)})</div>
            `).join('')}</div>` : ''}
          ` : '<div class="meta">Specify a workspace subdir or leave empty for workspace scan, or preview DESIGN.md / SPEC.md templates above.</div>'}
          ${opsState.archHealthResult ? `
            <div class="wt-card" style="margin-top:8px;border-color:var(--border)">
              <div class="panel-head" style="margin-bottom:4px">
                <strong>Architecture Graph Health: ${esc(String(opsState.archHealthResult.health_score))}/100 (Grade ${esc(opsState.archHealthResult.grade || 'A')})</strong>
                <span class="pill ${opsState.archHealthResult.circular_count === 0 ? 'ok' : 'demo'}">${esc(String(opsState.archHealthResult.scanned_files || 0))} files</span>
              </div>
              <div class="meta" style="margin-bottom:4px">
                <span class="pill subtle">Cycles: ${esc(String(opsState.archHealthResult.circular_count ?? 0))}</span>
                <span class="pill subtle">Hotspots: ${esc(String(opsState.archHealthResult.hotspot_count ?? 0))}</span>
                <span class="pill subtle">Duplicates: ${esc(String(opsState.archHealthResult.duplicate_count ?? 0))}</span>
              </div>
              <div class="meta mono">${esc((opsState.archHealthResult.recommendations || [])[0] || '')}</div>
            </div>
          ` : ''}
          ${opsState.qualityScaffold ? `
            <details open style="margin-top:8px">
              <summary class="meta mono">${esc(opsState.qualityScaffold.kind === 'vibe_spec' ? 'SPEC.md' : 'DESIGN.md')} Preview (${esc(opsState.qualityScaffold.preset || 'openspec')}, ${esc(String(opsState.qualityScaffold.bytes || 0))} bytes)</summary>
              <pre class="code-box" style="margin-top:6px;max-height:200px;overflow:auto">${esc(opsState.qualityScaffold.markdown || '')}</pre>
            </details>
          ` : ''}
        </div>
        <div class="roster-grid">${opsState.routeMatrix.map((m) => `
          <div class="wt-card" style="padding:9px 11px">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
              <strong>${esc(m.name)}</strong>
              <span class="pill ok">${esc(m.tier)} | ${esc(m.cost_tier)}</span>
            </div>
            <div class="meta mono" style="margin-bottom:6px">${esc(m.model_hint || m.model_family)}</div>
            <div class="meta">${(m.top_strengths || []).map((s) => `<span class="pill subtle">${esc(s.category)}:${s.score}</span>`).join(' ')}</div>
          </div>
        `).join('')}</div>`;
}

const panels = {
  rooms: renderOpsRooms,
  consensus: renderOpsConsensus,
  artifacts: renderOpsArtifacts,
  budgets: renderOpsBudgets,
  webhooks: renderOpsWebhooks,
  setup: renderOpsSetup,
  router: renderOpsRouter,
};

export function renderOpsPanel(tab, context) {
  const key = Object.hasOwn(panels, tab) ? tab : "router";
  return panels[key](context);
}
