const RAIL_KEY = 'collabhub.railCollapsed';

export function createOverviewStudio({ $, esc, t, state, toast }, sState) {
  /* ---------- Collapsible Navigation Rail ---------- */
  function applyRailCollapsed(collapsed) {
    const shell = $('#appShell');
    if (shell) shell.classList.toggle('rail-collapsed', Boolean(collapsed));
    try { localStorage.setItem(RAIL_KEY, collapsed ? '1' : '0'); } catch {}
  }

  function initRail() {
    let saved = false;
    try { saved = localStorage.getItem(RAIL_KEY) === '1'; } catch {}
    applyRailCollapsed(saved);
    $('#btnCollapseRail')?.addEventListener('click', () => {
      const next = !$('#appShell')?.classList.contains('rail-collapsed');
      applyRailCollapsed(next);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== '[' || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      const next = !$('#appShell')?.classList.contains('rail-collapsed');
      applyRailCollapsed(next);
    });
  }

  /* ---------- Overview 60fps Neural Fleet Constellation Canvas ---------- */
  let ovRadarPhase = 0;
  let ovRadarRaf = null;
  const ovRadarNodes = [];
  const reducedMotion = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function drawOverviewConstellation() {
    const canvas = $('#ovFleetCanvas');
    if (!canvas) return;
    if (state.view !== 'overview') return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth || 560;
    const h = canvas.clientHeight || 228;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return;
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx2d.clearRect(0, 0, w, h);

    const cx = w * 0.5;
    const cy = h * 0.5;
    const rx = Math.min(w * 0.37, 210);
    const ry = Math.min(h * 0.36, 82);
    const isLight = document.documentElement.dataset.theme === 'light';

    // Concentric orbital guides
    ctx2d.strokeStyle = isLight ? 'rgba(79, 70, 229, 0.14)' : 'rgba(129, 140, 248, 0.16)';
    ctx2d.lineWidth = 1;
    for (const s of [0.52, 1.0]) {
      ctx2d.beginPath();
      ctx2d.ellipse(cx, cy, rx * s, ry * s, 0, 0, Math.PI * 2);
      ctx2d.stroke();
    }

    const members = state.members || [];
    const activeSet = new Set((state.tasks || []).filter((tk) => ['running', 'dispatched', 'dispatching'].includes(tk.state)).map((tk) => tk.member));
    ovRadarNodes.length = 0;

    const stateColor = (st) => (st === 'online' ? '#34d399' : (st === 'idle' ? '#38bdf8' : (st === 'cooldown' || st === 'stale' ? '#fbbf24' : '#64748b')));

    members.forEach((m, i) => {
      const angle = (Math.PI * 2 * i) / Math.max(1, members.length) - Math.PI / 2 + (reducedMotion ? 0 : Math.sin(ovRadarPhase * 0.3 + i) * 0.04);
      const nx = cx + Math.cos(angle) * rx;
      const ny = cy + Math.sin(angle) * ry;
      const busy = activeSet.has(m.member);
      ovRadarNodes.push({ m, x: nx, y: ny, r: 17 });

      ctx2d.strokeStyle = busy ? 'rgba(56, 189, 248, 0.65)' : (['online', 'idle'].includes(m.state) ? 'rgba(129, 140, 248, 0.34)' : 'rgba(100, 116, 139, 0.2)');
      ctx2d.lineWidth = busy ? 1.8 : 1;
      ctx2d.beginPath();
      ctx2d.moveTo(cx, cy);
      ctx2d.lineTo(nx, ny);
      ctx2d.stroke();

      if (!reducedMotion && (busy || m.state === 'online')) {
        const p = (ovRadarPhase * (busy ? 0.55 : 0.22) + i * 0.23) % 1;
        ctx2d.fillStyle = busy ? '#38bdf8' : '#34d399';
        ctx2d.beginPath();
        ctx2d.arc(cx + (nx - cx) * p, cy + (ny - cy) * p, busy ? 3.2 : 2.1, 0, Math.PI * 2);
        ctx2d.fill();
      }
    });

    // Core Orb
    const pulse = reducedMotion ? 1 : 1 + Math.sin(ovRadarPhase * 1.4) * 0.08;
    const grad = ctx2d.createRadialGradient(cx, cy, 4, cx, cy, 30 * pulse);
    grad.addColorStop(0, 'rgba(129, 140, 248, 0.92)');
    grad.addColorStop(0.55, 'rgba(99, 102, 241, 0.3)');
    grad.addColorStop(1, 'rgba(99, 102, 241, 0)');
    ctx2d.fillStyle = grad;
    ctx2d.beginPath();
    ctx2d.arc(cx, cy, 30 * pulse, 0, Math.PI * 2);
    ctx2d.fill();

    ctx2d.fillStyle = '#6366f1';
    ctx2d.beginPath();
    ctx2d.arc(cx, cy, 16, 0, Math.PI * 2);
    ctx2d.fill();
    ctx2d.fillStyle = '#ffffff';
    ctx2d.font = '700 9.5px ui-monospace, Consolas, monospace';
    ctx2d.textAlign = 'center';
    ctx2d.textBaseline = 'middle';
    ctx2d.fillText('HUB', cx, cy + 0.5);

    for (const np of ovRadarNodes) {
      const col = stateColor(np.m.state);
      const busy = activeSet.has(np.m.member);
      if (busy) {
        const halo = np.r + (reducedMotion ? 5 : 4 + Math.sin(ovRadarPhase * 2.5) * 3);
        ctx2d.strokeStyle = 'rgba(56, 189, 248, 0.52)';
        ctx2d.lineWidth = 1.6;
        ctx2d.beginPath();
        ctx2d.arc(np.x, np.y, halo, 0, Math.PI * 2);
        ctx2d.stroke();
      }
      ctx2d.fillStyle = isLight ? '#ffffff' : '#0f1424';
      ctx2d.strokeStyle = col;
      ctx2d.lineWidth = 2;
      ctx2d.beginPath();
      ctx2d.arc(np.x, np.y, np.r, 0, Math.PI * 2);
      ctx2d.fill();
      ctx2d.stroke();

      ctx2d.fillStyle = isLight ? '#0f172a' : '#eef2ff';
      ctx2d.font = '700 9.5px ui-monospace, Consolas, monospace';
      ctx2d.fillText(String(np.m.member || '').toUpperCase().slice(0, 5), np.x, np.y + 0.5);
    }

    if (!reducedMotion && !document.hidden && state.view === 'overview') {
      ovRadarPhase += 0.024;
      ovRadarRaf = requestAnimationFrame(drawOverviewConstellation);
    } else {
      ovRadarRaf = null;
    }
  }

  function startOverviewConstellation() {
    if (ovRadarRaf !== null) return;
    if (state.view === 'overview' && !document.hidden) drawOverviewConstellation();
  }

  /* ---------- Overview Bento Studio Cards ---------- */
  function renderOverviewBento(overviewData) {
    startOverviewConstellation();
    const standaloneLink = $('#btnOpenStandaloneCockpit');
    if (standaloneLink) standaloneLink.hidden = false;
    const host = $('#studioBento');
    if (!host) return;
    const mcpSum = overviewData?.mcp_hub_summary || sState.mcp?.summary || { servers_count: 0, clients_detected: 0, drift_count: 0, cached_tools_total: 0 };
    const mq = Array.isArray(overviewData?.merge_queue) ? overviewData.merge_queue : sState.mergeQueue;
    sState.mergeQueue = mq;
    const readyCnt = mq.filter((q) => q.status === 'ready').length;
    const conflictCnt = mq.filter((q) => q.status === 'conflict').length;
    const openComments = Number(overviewData?.worktree_comments_open ?? 0);

    const mcpBadge = $('#navMcpCount');
    if (mcpBadge) mcpBadge.textContent = String(mcpSum.servers_count ?? mcpSum.total_servers ?? 0);
    const skBadge = $('#navSkillsCount');
    if (skBadge && sState.skills?.summary) skBadge.textContent = String(sState.skills.summary.skills_total || 0);

    const driftPill = (mcpSum.drift_count || 0) > 0
      ? `<span class="pill warn">${esc(t('bento.mcpDrift', { n: mcpSum.drift_count }))}</span>`
      : `<span class="pill ok">${esc(t('bento.mcpClean'))}</span>`;

    host.innerHTML = `
      <button type="button" class="bento-card" data-goto-view="mcphub">
        <div class="bento-top">
          <span class="bento-ico mcp">⌘</span>
          <span class="bento-title">${esc(t('bento.mcpTitle'))}</span>
          ${driftPill}
        </div>
        <div class="bento-sub">${esc(t('bento.mcpSub', {
          servers: mcpSum.servers_count ?? mcpSum.total_servers ?? 0,
          clients: mcpSum.clients_detected ?? 0,
          tools: mcpSum.cached_tools_total ?? 0,
        }))}</div>
        <span class="bento-cta">${esc(t('bento.open'))}</span>
      </button>
      <button type="button" class="bento-card" data-goto-view="skills">
        <div class="bento-top">
          <span class="bento-ico skills">❖</span>
          <span class="bento-title">${esc(t('bento.skillsTitle'))}</span>
          <span class="pill demo">${esc(t('bento.skillsTag'))}</span>
        </div>
        <div class="bento-sub">${esc(t('bento.skillsSub'))}</div>
        <span class="bento-cta">${esc(t('bento.open'))}</span>
      </button>
      <button type="button" class="bento-card" data-goto-view="worktrees">
        <div class="bento-top">
          <span class="bento-ico queue">⑂</span>
          <span class="bento-title">${esc(t('bento.mqTitle'))}</span>
          <span class="pill ${conflictCnt > 0 ? 'off' : (readyCnt > 0 ? 'ok' : '')}">${mq.length} queued</span>
        </div>
        <div class="bento-sub">${esc(t('bento.mqSub', { ready: readyCnt, conflict: conflictCnt, comments: openComments }))}</div>
        <span class="bento-cta">${esc(t('bento.open'))}</span>
      </button>`;
  }

  function bindEvents() {
    initRail();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.view === 'overview') startOverviewConstellation();
    });
    $('#ovFleetCanvas')?.addEventListener('click', (e) => {
      const rect = e.target.getBoundingClientRect();
      const hit = ovRadarNodes.find((np) => Math.hypot(np.x - (e.clientX - rect.left), np.y - (e.clientY - rect.top)) <= np.r + 6);
      if (hit) toast(`${hit.m.name || hit.m.member}: ${hit.m.state} | ${hit.m.detail || hit.m.channel}`, 'info', 3000);
    });
  }

  return { renderOverviewBento, startOverviewConstellation, bindEvents };
}
