import { bindStudioTabs, renderPlainDiff } from './studio-dom.js';

function buildDemoMcpHub() {
  return {
    scanned_at: new Date().toISOString(),
    clients: [
      { id: 'antigravity', name: 'Antigravity', format: 'json', exists: true, servers_count: 4, secret_inline_count: 0 },
      { id: 'codex', name: 'Codex', format: 'toml', exists: true, servers_count: 3, secret_inline_count: 0 },
      { id: 'claude-code', name: 'Claude Code', format: 'json', exists: true, servers_count: 3, secret_inline_count: 0 },
      { id: 'cursor', name: 'Cursor', format: 'json', exists: false, servers_count: 0, secret_inline_count: 0 },
    ],
    servers: [
      {
        id: 'collab-hub', name: 'CollabHub', transport: 'stdio', command: 'node', args: ['src/mcp-server.mjs'],
        url: null, env_keys: [], header_keys: [], group_name: 'core', tags: ['orchestration'], registered: true, enabled: true,
        secret_inline: false, last_probe_ok: true, last_probe_tools_count: 43,
        last_probe_tools: [
          { name: 'collab_dispatch', description: 'Dispatch bounded background task to any registered agent' },
          { name: 'collab_mcp_find_tools', description: 'Meta-MCP lazy tool discovery across all probed servers' },
          { name: 'collab_merge_queue', description: 'Speculative git merge-tree conflict check & serialized merge queue' },
          { name: 'collab_skills_hub', description: 'Cross-agent SKILL.md and AGENTS.md/CLAUDE.md sync' },
        ],
        client_presence: { antigravity: 'present', codex: 'present', 'claude-code': 'present' },
      },
      {
        id: 'mcp-agent-mail', name: 'Agent Mail', transport: 'http', command: null, args: [],
        url: 'http://127.0.0.1:5291/mcp', env_keys: [], header_keys: [], group_name: 'core', tags: ['mail', 'leases'], registered: true, enabled: true,
        secret_inline: false, last_probe_ok: true, last_probe_tools_count: 18,
        last_probe_tools: [
          { name: 'file_reservation_paths', description: 'Acquire advisory file lease before concurrent edits' },
          { name: 'send_message', description: 'Send threaded update to peer agents' },
        ],
        client_presence: { antigravity: 'present', codex: 'present', 'claude-code': 'present' },
      },
      {
        id: 'github-mcp', name: 'GitHub MCP', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'],
        url: null, env_keys: ['GITHUB_PERSONAL_ACCESS_TOKEN'], header_keys: [], group_name: 'vcs', tags: ['git'], registered: true, enabled: true,
        secret_inline: false, last_probe_ok: true, last_probe_tools_count: 8,
        last_probe_tools: [
          { name: 'search_repositories', description: 'Search GitHub repositories by topic or query' },
          { name: 'create_pull_request', description: 'Create a pull request from a verified branch' },
        ],
        client_presence: { antigravity: 'present', codex: 'drifted', 'claude-code': 'missing' },
      },
      {
        id: 'filesystem', name: 'Filesystem', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'],
        url: null, env_keys: [], header_keys: [], group_name: 'local', tags: ['fs'], registered: false, enabled: true,
        secret_inline: false, last_probe_ok: null, last_probe_tools_count: null, last_probe_tools: [],
        client_presence: { antigravity: 'present', codex: 'missing', 'claude-code': 'present' },
      },
    ],
    summary: { total_servers: 4, registered_count: 3, clients_detected: 3, synced_pairs: 9, drift_count: 1, cached_tools_total: 8 },
  };
}

export function createMcpStudio({ $, $$, esc, t, state, apiGet, apiPost, toast, openModal, closeModal }, sState) {

  async function loadMcpHub({ quiet = false } = {}) {
    try {
      if (state.demo) {
        sState.mcp = sState.mcp || buildDemoMcpHub();
      } else {
        sState.mcp = await apiGet('/api/mcp-hub');
      }
      renderMcpHub();
      await searchMcpTools($('#mcpToolQuery')?.value || '');
      await loadMcpSnippet();
    } catch (err) {
      if (!quiet) toast(String(err.message || err), 'error');
    }
  }

  function renderMcpHub() {
    const snap = sState.mcp;
    if (!snap) return;
    const sum = snap.summary || {};
    const navCnt = $('#navMcpCount');
    if (navCnt) navCnt.textContent = String(sum.total_servers || 0);
    const matCnt = $('#mcpMatrixCount');
    if (matCnt) matCnt.textContent = `${sum.total_servers || 0}`;

    const kpiRow = $('#mcpKpiRow');
    if (kpiRow) {
      kpiRow.innerHTML = `
        <div class="studio-kpi"><span class="studio-kpi-label">${esc(t('mcp.kpiServers'))}</span><span class="studio-kpi-val">${sum.total_servers || 0}</span></div>
        <div class="studio-kpi"><span class="studio-kpi-label">${esc(t('mcp.kpiClients'))}</span><span class="studio-kpi-val">${sum.clients_detected || 0} / ${(snap.clients || []).length}</span></div>
        <div class="studio-kpi ${sum.drift_count ? 'warn' : 'ok'}"><span class="studio-kpi-label">${esc(t('mcp.kpiDrift'))}</span><span class="studio-kpi-val">${sum.drift_count || 0}</span></div>
        <div class="studio-kpi accent"><span class="studio-kpi-label">${esc(t('mcp.kpiTools'))}</span><span class="studio-kpi-val">${sum.cached_tools_total || 0}</span></div>`;
    }

    const chipBar = $('#mcpClientChips');
    if (chipBar) {
      chipBar.innerHTML = (snap.clients || []).map((c) => `
        <span class="client-chip ${c.exists ? 'detected' : 'missing'}">
          <i class="dot"></i>
          <strong>${esc(c.name)}</strong>
          <span class="chip-meta">${c.exists ? `${c.servers_count} | ${c.format.toUpperCase()}` : 'not found'}</span>
          ${c.secret_inline_count ? `<span class="pill warn">⚠ ${c.secret_inline_count} inline secret</span>` : ''}
        </span>`).join('');
    }

    const wrap = $('#mcpMatrixWrap');
    if (!wrap) return;
    const servers = snap.servers || [];
    const activeClients = (snap.clients || []).filter((c) => c.exists);
    if (!servers.length) {
      wrap.innerHTML = `<div class="mini-empty">${esc(t('mcp.empty'))}</div>`;
      return;
    }
    const headers = activeClients.map((c) => `<th>${esc(c.name)}</th>`).join('');
    const rows = servers.map((s) => {
      const cells = activeClients.map((c) => {
        const st = s.client_presence?.[c.id] || 'missing';
        const cls = st === 'present' ? 'ok' : (st === 'drifted' ? 'warn' : 'subtle');
        const label = st === 'present' ? '● synced' : (st === 'drifted' ? '▲ drifted' : '○ missing');
        return `<td><span class="pill ${cls}">${label}</span></td>`;
      }).join('');
      const probePill = s.last_probe_ok === true
        ? `<span class="pill ok">✓ ${s.last_probe_tools_count ?? 0} tools</span>`
        : (s.last_probe_ok === false ? `<span class="pill off" title="${esc(s.last_probe_detail || '')}">✕ error</span>` : `<span class="pill subtle">unprobed</span>`);
      const secWarn = s.secret_inline ? `<span class="pill warn" title="Inline secret detected in local client config; sync blocked">⚠ secret_inline</span>` : '';
      const envTags = (s.env_keys || []).map((k) => `<code class="env-tag">${esc(k)}</code>`).join(' ');
      const targetTxt = s.transport === 'stdio' ? `${s.command || ''} ${(s.args || []).slice(0, 2).join(' ')}` : (s.url || '');
      return `<tr>
        <td>
          <div class="cell-primary"><strong>${esc(s.id)}</strong> <span class="pill subtle">${esc(s.transport)}</span> <span class="pill subtle">${esc(s.group_name || 'default')}</span> ${secWarn}</div>
          <div class="cell-sub mono-trunc" title="${esc(targetTxt)}">${esc(targetTxt)}</div>
          ${envTags ? `<div class="cell-env">${envTags}</div>` : ''}
        </td>
        ${cells}
        <td>${probePill}</td>
        <td class="cell-actions">
          <button type="button" class="btn ghost sm" data-mcp-probe="${esc(s.id)}">${esc(t('mcp.probe'))}</button>
          ${s.registered && !state.demo ? `<button type="button" class="btn danger sm" data-mcp-remove="${esc(s.id)}">${esc(t('mcp.remove'))}</button>` : ''}
        </td>
      </tr>`;
    }).join('');
    wrap.innerHTML = `<table><thead><tr><th>MCP Server</th>${headers}<th>Probe / Tools</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  async function searchMcpTools(query = '') {
    try {
      let data;
      if (state.demo) {
        const snap = sState.mcp || buildDemoMcpHub();
        const needle = String(query || '').trim().toLowerCase();
        const matches = [];
        let total = 0;
        for (const s of snap.servers) {
          for (const tool of (s.last_probe_tools || [])) {
            total += 1;
            if (!needle || tool.name.toLowerCase().includes(needle) || tool.description.toLowerCase().includes(needle) || s.id.toLowerCase().includes(needle)) {
              matches.push({ server_id: s.id, server_name: s.name, transport: s.transport, tool_name: tool.name, description: tool.description });
            }
          }
        }
        data = { servers_indexed: 3, total_indexed_tools: total, matched_count: matches.length, matches };
      } else {
        data = await apiGet(`/api/mcp-hub/tools?q=${encodeURIComponent(query)}`);
      }
      sState.mcpTools = data.matches || [];
      const meta = $('#mcpToolsMeta');
      if (meta) meta.textContent = t('mcp.toolsMeta', { matched: data.matched_count || 0, servers: data.servers_indexed || 0, total: data.total_indexed_tools || 0 });
      const box = $('#mcpToolCatalog');
      if (!box) return;
      if (!sState.mcpTools.length) {
        box.innerHTML = `<div class="mini-empty">${esc(t('mcp.toolsEmpty'))}</div>`;
        return;
      }
      box.innerHTML = sState.mcpTools.map((m) => `
        <div class="tool-card">
          <div class="tool-card-top">
            <code class="tool-name">${esc(m.tool_name)}</code>
            <span class="pill subtle">${esc(m.server_id)}</span>
          </div>
          <p class="tool-desc">${esc(m.description || '—')}</p>
          <div class="tool-foot">
            <span class="meta">${esc(m.transport || 'stdio')}</span>
            <button type="button" class="btn ghost sm" data-mcp-open-proxy="${esc(m.server_id)}::${esc(m.tool_name)}">${esc(t('mcp.callBtn'))}</button>
          </div>
        </div>`).join('');
    } catch (err) {
      toast(String(err.message || err), 'error');
    }
  }

  async function runMcpSync(confirmed) {
    const clientId = $('#mcpSyncClient')?.value || 'antigravity';
    const summaryEl = $('#mcpSyncSummary');
    const diffEl = $('#mcpSyncDiff');
    const applyBtn = $('#btnMcpSyncApply');
    try {
      let res;
      if (state.demo) {
        res = {
          mode: confirmed ? 'applied' : 'dry_run',
          applied: Boolean(confirmed),
          client_id: clientId,
          target_basename: clientId === 'codex' ? 'config.toml' : 'mcp_config.json',
          backup_basename: `${clientId === 'codex' ? 'config.toml' : 'mcp_config.json'}.bak.2026-11-27T06-30-00Z`,
          added: ['github-mcp'],
          updated: [],
          unchanged: ['collab-hub', 'mcp-agent-mail'],
          blocked_secrets: [],
          diff_preview: `--- ${clientId} (current)\n+++ ${clientId} (proposed)\n+ [mcp_servers.github-mcp]\n+ command = "npx"\n+ args = ["-y", "@modelcontextprotocol/server-github"]\n+ GITHUB_PERSONAL_ACCESS_TOKEN = "\${GITHUB_PERSONAL_ACCESS_TOKEN}"`,
        };
      } else {
        res = await apiPost('/api/mcp-hub/sync', { client_id: clientId, confirmed: Boolean(confirmed) });
      }
      sState.mcpSyncPlan = res;
      if (summaryEl) {
        summaryEl.hidden = false;
        summaryEl.innerHTML = `
          <span class="pill ${res.applied ? 'ok' : 'demo'}">${res.applied ? 'APPLIED' : 'DRY-RUN PREVIEW'}</span>
          <span>Target: <code>${esc(res.target_basename)}</code></span>
          <span>Backup: <code>${esc(res.backup_basename || 'new file')}</code></span>
          <span class="pill ok">+${(res.added || []).length} added</span>
          <span class="pill warn">~${(res.updated || []).length} updated</span>
          <span class="pill subtle">=${(res.unchanged || []).length} unchanged</span>
          ${(res.blocked_secrets || []).length ? `<span class="pill off">⛔ ${res.blocked_secrets.length} blocked (secret_inline)</span>` : ''}`;
      }
      if (diffEl) {
        diffEl.hidden = false;
        renderPlainDiff(diffEl, res.diff_preview);
      }
      if (applyBtn) applyBtn.disabled = state.demo ? false : Boolean(res.applied);
      if (confirmed) {
        toast(state.demo ? 'Demo preview: simulated .bak-backed sync (no host files modified).' : `Synced ${res.client_id} with backup ${res.backup_basename || ''}`, 'success');
        if (!state.demo) await loadMcpHub({ quiet: true });
      }
    } catch (err) {
      toast(String(err.message || err), 'error');
    }
  }

  async function loadMcpSnippet() {
    const clientId = $('#mcpSnippetClient')?.value || 'antigravity';
    const out = $('#mcpSnippetOut');
    if (!out) return;
    try {
      if (state.demo) {
        out.textContent = clientId === 'codex'
          ? '[mcp_servers.collab-hub]\ncommand = "node"\nargs = ["src/mcp-server.mjs"]\n\n[mcp_servers.github-mcp]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-github"]\n[mcp_servers.github-mcp.env]\nGITHUB_PERSONAL_ACCESS_TOKEN = "${GITHUB_PERSONAL_ACCESS_TOKEN}"'
          : JSON.stringify({ mcpServers: { 'collab-hub': { command: 'node', args: ['src/mcp-server.mjs'] }, 'github-mcp': { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_PERSONAL_ACCESS_TOKEN}' } } } }, null, 2);
      } else {
        const res = await apiGet(`/api/mcp-hub/snippet?client_id=${encodeURIComponent(clientId)}`);
        out.textContent = res.snippet || '';
      }
    } catch (err) {
      out.textContent = String(err.message || err);
    }
  }

  async function submitRegisterMcp() {
    const errEl = $('#mcpErr');
    if (errEl) errEl.textContent = '';
    const transport = $('#mcpTransport')?.value || 'stdio';
    const rawArgs = ($('#mcpArgs')?.value || '').trim();
    let args = [];
    if (rawArgs) {
      if (rawArgs.startsWith('[')) {
        try { args = JSON.parse(rawArgs); } catch { if (errEl) errEl.textContent = 'Invalid JSON array for args'; return; }
      } else {
        args = rawArgs.split(/\s+/).filter(Boolean);
      }
    }
    const payload = {
      id: ($('#mcpId')?.value || '').trim(),
      name: ($('#mcpName')?.value || '').trim(),
      transport,
      group_name: ($('#mcpGroup')?.value || 'core').trim(),
      command: transport === 'stdio' ? ($('#mcpCommand')?.value || '').trim() : null,
      args: transport === 'stdio' ? args : [],
      url: transport !== 'stdio' ? ($('#mcpUrl')?.value || '').trim() : null,
      env_keys: ($('#mcpEnvKeys')?.value || '').split(',').map((s) => s.trim()).filter(Boolean),
      tags: ($('#mcpTags')?.value || '').split(',').map((s) => s.trim()).filter(Boolean),
    };
    try {
      await apiPost('/api/mcp-hub/register', payload);
      closeModal('modalMcpBg');
      toast(`Registered MCP server "${payload.id}"`, 'success');
      await loadMcpHub({ quiet: true });
    } catch (err) {
      if (errEl) errEl.textContent = String(err.message || err);
    }
  }

  function bindEvents() {
    $('#btnMcpRefresh')?.addEventListener('click', () => loadMcpHub());
    $('#btnMcpImport')?.addEventListener('click', async () => {
      if (state.demo) { toast('Demo mode: discovered servers already loaded.', 'info'); return; }
      try {
        const res = await apiPost('/api/mcp-hub/import', {});
        toast(`Imported ${res.imported_count} MCP server(s) into canonical registry.`, 'success');
        await loadMcpHub({ quiet: true });
      } catch (err) { toast(String(err.message || err), 'error'); }
    });
    $('#btnOpenMcpModal')?.addEventListener('click', () => openModal('modalMcpBg'));
    $('#mcpTransport')?.addEventListener('change', (e) => {
      const isStdio = e.target.value === 'stdio';
      const sf = $('#mcpStdioFields');
      const hf = $('#mcpHttpFields');
      if (sf) sf.hidden = !isStdio;
      if (hf) hf.hidden = isStdio;
    });
    $('#btnSaveMcp')?.addEventListener('click', submitRegisterMcp);

    bindStudioTabs({ $, $$ }, {
      selector: '#mcpStudioTabs .tab-btn', datasetKey: 'mcpTab', panePrefix: '#mcp-pane-', tabs: ['router', 'sync', 'snippet'],
    });
    $('#btnMcpFindTools')?.addEventListener('click', () => searchMcpTools($('#mcpToolQuery')?.value || ''));
    $('#mcpToolQuery')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchMcpTools(e.target.value); });
    $('#btnCloseMcpProxy')?.addEventListener('click', () => { if ($('#mcpProxyBox')) $('#mcpProxyBox').hidden = true; });
    $('#btnRunMcpProxy')?.addEventListener('click', async () => {
      const active = sState.mcpActiveTool;
      if (!active) return;
      const out = $('#mcpProxyOut');
      if (out) { out.hidden = false; out.textContent = 'Calling tool via Meta-MCP gateway…'; }
      let parsedArgs = {};
      try { parsedArgs = JSON.parse($('#mcpProxyArgs')?.value || '{}'); } catch {
        if (out) out.textContent = 'Error: Arguments must be valid JSON.';
        return;
      }
      try {
        if (state.demo) {
          if (out) out.textContent = JSON.stringify({ demo: true, server_id: active.serverId, tool_name: active.toolName, duration_ms: 42, result: { ok: true, note: 'Simulated Meta-MCP lazy tool response' } }, null, 2);
          return;
        }
        const res = await apiPost('/api/mcp-hub/call', { server_id: active.serverId, tool_name: active.toolName, arguments: parsedArgs });
        if (out) out.textContent = JSON.stringify(res, null, 2);
      } catch (err) {
        if (out) out.textContent = `Error: ${err.message || err}`;
      }
    });

    $('#btnMcpSyncDry')?.addEventListener('click', () => runMcpSync(false));
    $('#btnMcpSyncApply')?.addEventListener('click', () => runMcpSync(true));
    $('#mcpSyncClient')?.addEventListener('change', () => { if ($('#btnMcpSyncApply')) $('#btnMcpSyncApply').disabled = true; });
    $('#btnMcpGenSnippet')?.addEventListener('click', loadMcpSnippet);
    $('#mcpSnippetClient')?.addEventListener('change', loadMcpSnippet);
    $('#btnMcpCopySnippet')?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText($('#mcpSnippetOut')?.textContent || ''); toast(t('common.copied'), 'success', 2000); }
      catch { toast(t('common.copyFail'), 'warn'); }
    });
  }

  function handleClick(el) {
    const probeBtn = el.closest('[data-mcp-probe]');
    if (probeBtn) {
      return (async () => {
        const id = probeBtn.getAttribute('data-mcp-probe');
        if (state.demo) { toast(`Demo probe: ${id} healthy | tools indexed.`, 'success'); return; }
        probeBtn.disabled = true;
        probeBtn.textContent = t('mcp.probing');
        try {
          const res = await apiPost('/api/mcp-hub/probe', { id });
          toast(res.detail || `Probed ${id}`, res.ok ? 'success' : 'error');
          await loadMcpHub({ quiet: true });
        } catch (err) { toast(String(err.message || err), 'error'); }
        finally { probeBtn.disabled = false; probeBtn.textContent = t('mcp.probe'); }
        return;
      })();
    }

    const remMcp = el.closest('[data-mcp-remove]');
    if (remMcp) {
      return (async () => {
        try {
          await apiPost('/api/mcp-hub/remove', { id: remMcp.getAttribute('data-mcp-remove') });
          toast('Removed MCP server from registry.', 'success');
          await loadMcpHub({ quiet: true });
        } catch (err) { toast(String(err.message || err), 'error'); }
        return;
      })();
    }

    const openProxy = el.closest('[data-mcp-open-proxy]');
    if (openProxy) {
      return (async () => {
        const [serverId, toolName] = openProxy.getAttribute('data-mcp-open-proxy').split('::');
        sState.mcpActiveTool = { serverId, toolName };
        const box = $('#mcpProxyBox');
        if (box) box.hidden = false;
        if ($('#mcpProxyTarget')) $('#mcpProxyTarget').textContent = `${serverId} → ${toolName}`;
        if ($('#mcpProxyOut')) $('#mcpProxyOut').hidden = true;
        box?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        return;
      })();
    }

    return null;
  }

  return { loadMcpHub, renderMcpHub, bindEvents, handleClick };
}
