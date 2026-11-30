/**
 * CollabHub v3.2.0 — Dual-Graph Coverage Map, PageRank Repo Map, Blast Radius,
 * Stuck-Loop Radar, Verifiable Receipts & Interrupt-Resume Approval Gates Studio.
 * Zero runtime dependencies; strict CSP (`script-src 'self'`, no inline handlers); bilingual EN/中文; GitHub Pages demo parity.
 */
'use strict';

const GRAPH_I18N = {
  en: {
    'nav.graph': 'Graph & Gates',
    'nav.graphAlt': '双图与审批闸门',
    'quick.graph': 'Graph & Gates',
    'view.graph.sub': 'Dual-Graph PageRank Map, Blast Radius, Stuck Radar, Verifiable Receipts & Approval Resume',
    'graph.title': 'Dual-Graph Engineering Map & Runtime Safety Gates',
    'graph.sub': 'ARTEX Dual-Graph + Aider PageRank Repo Map & Blast Radius + OpenHands Stuck Radar + LangGraph Interrupt-Resume Gates.',
    'graph.tabMap': 'Dual-Graph & Repo Map',
    'graph.tabFrontier': 'Intent Frontier & Receipts',
    'graph.tabGates': 'Approval Queue & Brakes',
    'graph.kpiAssets': 'Discovered Assets',
    'graph.kpiCoverage': 'Asset Coverage',
    'graph.kpiIntents': 'Active Intents',
    'graph.kpiVerified': 'Verified Findings',
    'graph.kpiPending': 'Pending Approvals',
    'graph.kpiStuck': 'Stuck Loops',
    'graph.scanBtn': 'Scan Project Assets',
    'graph.distillBtn': 'Distill Context',
    'graph.refreshBtn': 'Refresh',
    'graph.assetLane': 'SHARED ASSET GRAPH (COVERAGE & BLAST RADIUS)',
    'graph.expLane': 'EXPLORATION GRAPH (GOAL → INTENT → EVIDENCE)',
    'graph.inspectorIdle': 'Click any Asset or Exploration node in the Dual-Graph SVG to inspect PageRank, exports, Blast Radius, anchors, and SHA-256 receipts.',
    'graph.rankTitle': 'Top Structural Assets (Personalized PageRank Repo Map)',
    'graph.stuckOk': 'Stuck-Loop Radar: healthy (0 active loops detected)',
    'graph.addNodeTitle': 'Add Exploration Goal / Intent / Finding',
    'graph.addReceiptTitle': 'Record Evidence Receipt ("Keep Its Receipts")',
    'graph.addBrakeTitle': 'Add Runtime Execution Brake / Scope Gate',
    'graph.pendingQueue': 'Human-in-the-Loop Approval & Resume Queue',
    'graph.brakesList': 'Configured Execution Brakes',
  },
  zh: {
    'nav.graph': '双图与审批闸门',
    'nav.graphAlt': 'Graph & Gates',
    'quick.graph': '双图与审批闸门',
    'view.graph.sub': '双图 PageRank 代码地图、变更影响面、卡死雷达、SHA-256 证据收据与原地恢复审批闸门',
    'graph.title': '双图工程编排视图与运行时安全闸门',
    'graph.sub': '融合 ARTEX 双图拓扑 + Aider PageRank 影响面分析 + OpenHands 卡死检测雷达 + LangGraph 原地审批恢复闸门。',
    'graph.tabMap': '双图拓扑与代码地图',
    'graph.tabFrontier': '探索意图与证据收据',
    'graph.tabGates': '审批队列与执行刹车',
    'graph.kpiAssets': '已发现资产',
    'graph.kpiCoverage': '资产覆盖率',
    'graph.kpiIntents': '活跃探索意图',
    'graph.kpiVerified': '已验证发现',
    'graph.kpiPending': '待人工审批',
    'graph.kpiStuck': '卡死循环预警',
    'graph.scanBtn': '扫描工程资产',
    'graph.distillBtn': '蒸馏双图上下文',
    'graph.refreshBtn': '刷新视图',
    'graph.assetLane': '共享资产图 (ASSET GRAPH | 覆盖率与影响面)',
    'graph.expLane': '任务探索图 (GOAL → INTENT → FACT / FINDING)',
    'graph.inspectorIdle': '点击上方双图 SVG 中的任意资产或探索节点，即可查看 PageRank 核心度、导出符号、影响面反推与关联 SHA-256 证据收据。',
    'graph.rankTitle': '核心结构资产榜 (Aider Personalized PageRank Repo Map)',
    'graph.stuckOk': '卡死循环雷达：运行正常（未检测到空转或重复失败循环）',
    'graph.addNodeTitle': '新增探索目标 / 意图 / 发现',
    'graph.addReceiptTitle': '录入不可变证据收据',
    'graph.addBrakeTitle': '新增运行时执行刹车 / 范围闸门',
    'graph.pendingQueue': '高危动作审批与原地恢复队列',
    'graph.brakesList': '已配置执行刹车规则',
  },
};

export function registerGraphStudioI18n(I18N) {
  Object.assign(I18N.en, GRAPH_I18N.en);
  Object.assign(I18N.zh, GRAPH_I18N.zh);
}

function buildStaticGraphDemo() {
  const now = new Date().toISOString();
  const missionId = 'pb_dual_demo_v32';
  const assets = [
    { asset_id: 'ast_repo_demo', project: 'collab-hub', kind: 'repo', name: 'collab-hub', ref_path: '.', scope_status: 'in_scope', coverage_status: 'covered', meta: {} },
    { asset_id: 'ast_mod_db', project: 'collab-hub', kind: 'module', name: 'db.mjs', ref_path: 'src/db.mjs', scope_status: 'in_scope', coverage_status: 'covered', meta: { exports: ['openHubDb', 'logEvent', 'parseTaskRow'] } },
    { asset_id: 'ast_mod_exec', project: 'collab-hub', kind: 'module', name: 'executors.mjs', ref_path: 'src/executors.mjs', scope_status: 'in_scope', coverage_status: 'flagged', meta: { exports: ['dispatchBackgroundTask', 'pollBackgroundTask', 'cancelTask'] } },
    { asset_id: 'ast_ep_disp', project: 'collab-hub', kind: 'endpoint', name: '/api/tasks/dispatch', ref_path: '/api/tasks/dispatch', scope_status: 'in_scope', coverage_status: 'flagged', meta: {} },
    { asset_id: 'ast_tbl_apr', project: 'collab-hub', kind: 'table', name: 'approval_requests', ref_path: 'table:approval_requests', scope_status: 'in_scope', coverage_status: 'in_progress', meta: {} },
    { asset_id: 'ast_tst_v32', project: 'collab-hub', kind: 'test', name: 'v32-dual-graph.test.mjs', ref_path: 'test/v32-dual-graph-gates.test.mjs', scope_status: 'in_scope', coverage_status: 'covered', meta: {} },
  ];
  const asset_edges = [
    { edge_id: 'ae_d1', from_asset_id: 'ast_mod_exec', to_asset_id: 'ast_mod_db', relation: 'depends_on' },
    { edge_id: 'ae_d2', from_asset_id: 'ast_mod_exec', to_asset_id: 'ast_ep_disp', relation: 'exposes' },
    { edge_id: 'ae_d3', from_asset_id: 'ast_mod_db', to_asset_id: 'ast_tbl_apr', relation: 'reads_writes' },
    { edge_id: 'ae_d4', from_asset_id: 'ast_tst_v32', to_asset_id: 'ast_mod_exec', relation: 'verifies' },
    { edge_id: 'ae_d5', from_asset_id: 'ast_tst_v32', to_asset_id: 'ast_mod_db', relation: 'verifies' },
  ];
  const nodes = [
    { node_id: 'exp_goa_1', mission_id: missionId, project: 'collab-hub', kind: 'goal', title: 'Audit dispatch concurrency & gate invariants', detail: 'Ensure one-time approval consumption and dual-graph coverage.', status: 'in_progress', priority: 95, severity: 'info', created_at: now, updated_at: now },
    { node_id: 'exp_int_1', mission_id: missionId, project: 'collab-hub', kind: 'intent', title: '[backend_core] Verify BEGIN IMMEDIATE gate atomicity', detail: 'Inspect preGate vs txGate transaction isolation.', status: 'completed', priority: 90, severity: 'info', owner_agent: 'codex', created_at: now, updated_at: now },
    { node_id: 'exp_int_2', mission_id: missionId, project: 'collab-hub', kind: 'intent', title: '[grunt_ops] Run E2E gate replay & expiry tests', detail: 'Execute full test suite across SQLite WAL.', status: 'claimed', priority: 80, severity: 'info', owner_agent: 'dsh', created_at: now, updated_at: now },
    { node_id: 'exp_fnd_1', mission_id: missionId, project: 'collab-hub', kind: 'finding', title: 'Approval token bound to canonical prompt SHA-256', detail: 'Verified that tampered prompt fails closed with APPROVAL_PAYLOAD_MISMATCH.', status: 'verified', priority: 92, severity: 'high', verified_receipt_id: 'rcp_demo_1', created_at: now, updated_at: now },
    { node_id: 'exp_fnd_2', mission_id: missionId, project: 'collab-hub', kind: 'finding', title: 'Unverified hypothesis on retry_brake window', detail: 'Needs test receipt confirming terminal state filter.', status: 'hypothesis', priority: 70, severity: 'medium', created_at: now, updated_at: now },
  ];
  const edges = [
    { edge_id: 'ee_1', mission_id: missionId, from_node_id: 'exp_goa_1', to_node_id: 'exp_int_1', relation: 'spawns' },
    { edge_id: 'ee_2', mission_id: missionId, from_node_id: 'exp_goa_1', to_node_id: 'exp_int_2', relation: 'spawns' },
    { edge_id: 'ee_3', mission_id: missionId, from_node_id: 'exp_int_1', to_node_id: 'exp_fnd_1', relation: 'yields' },
    { edge_id: 'ee_4', mission_id: missionId, from_node_id: 'exp_int_2', to_node_id: 'exp_fnd_2', relation: 'yields' },
  ];
  const anchors = [
    { anchor_id: 'anc_1', mission_id: missionId, node_id: 'exp_int_1', asset_id: 'ast_mod_exec', anchor_role: 'verifies' },
    { anchor_id: 'anc_2', mission_id: missionId, node_id: 'exp_fnd_1', asset_id: 'ast_ep_disp', anchor_role: 'impacts' },
    { anchor_id: 'anc_3', mission_id: missionId, node_id: 'exp_int_2', asset_id: 'ast_tbl_apr', anchor_role: 'targets' },
  ];
  const receipts = [
    {
      receipt_id: 'rcp_demo_1',
      mission_id: missionId,
      project: 'collab-hub',
      node_id: 'exp_fnd_1',
      asset_id: 'ast_mod_exec',
      kind: 'test_run',
      actor: 'codex',
      summary: 'node --test: payload mismatch & replay protection passed',
      command_or_ref: 'node --test test/v32-dual-graph-gates.test.mjs',
      exit_code: 0,
      payload_sha256: 'e3b0c44298fc1c149afbf4c8996fb924',
      payload_text: '✔ Approval token rejected on tampered prompt & second replay',
      created_at: now,
    },
  ];
  const rank_assets = [
    { asset_id: 'ast_mod_db', kind: 'module', name: 'db.mjs', ref_path: 'src/db.mjs', rank_score: 0.3421, in_degree: 2, out_degree: 1, coverage_status: 'covered', exports: ['openHubDb', 'logEvent', 'parseTaskRow'] },
    { asset_id: 'ast_mod_exec', kind: 'module', name: 'executors.mjs', ref_path: 'src/executors.mjs', rank_score: 0.2895, in_degree: 1, out_degree: 2, coverage_status: 'flagged', exports: ['dispatchBackgroundTask', 'pollBackgroundTask', 'cancelTask'] },
    { asset_id: 'ast_ep_disp', kind: 'endpoint', name: '/api/tasks/dispatch', ref_path: '/api/tasks/dispatch', rank_score: 0.1642, in_degree: 1, out_degree: 0, coverage_status: 'flagged', exports: [] },
    { asset_id: 'ast_tbl_apr', kind: 'table', name: 'approval_requests', ref_path: 'table:approval_requests', rank_score: 0.132, in_degree: 1, out_degree: 0, coverage_status: 'in_progress', exports: [] },
  ];
  const brakes = [
    { brake_id: 'brk_demo_1', name: 'Require approval for DB migrations', kind: 'risk_gate', scope_project: '*', target_pattern: '*db.mjs*,*migration*', action_types: ['task_dispatch'], risk_level: 'high', threshold: null, effect: 'require_approval', reason: 'Schema changes require human sign-off', enabled: true },
    { brake_id: 'brk_demo_2', name: 'Batch fanout governor', kind: 'fanout_brake', scope_project: '*', target_pattern: '*', action_types: ['task_dispatch'], risk_level: 'medium', threshold: 6, effect: 'require_approval', reason: 'Pause autonomous fanout above 6 tasks per batch', enabled: true },
    { brake_id: 'brk_demo_3', name: 'Stop repeated error loops', kind: 'stuck_brake', scope_project: '*', target_pattern: '*', action_types: ['task_dispatch'], risk_level: 'high', threshold: 1, effect: 'require_approval', reason: 'Pause after stuck-loop detection', enabled: true },
  ];
  const approvals = [
    {
      approval_id: 'apr_demo_1',
      status: 'pending',
      risk_level: 'high',
      action_type: 'task_dispatch',
      actor: 'collab-hub',
      member: 'dsh',
      project_dir: 'D:/workspace/collab-hub',
      summary: 'Dispatch dsh (implementer): Refactor src/db.mjs migration index',
      payload_sha256: '9f86d081884c7d659a2feaa0c55ad015',
      can_resume: true,
      matched_brake_id: 'brk_demo_1',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      created_at: now,
    },
  ];
  return {
    mission_id: missionId,
    missions: [{ mission_id: missionId, project: 'collab-hub', node_count: nodes.length, updated_at: now }],
    assets,
    asset_edges,
    nodes,
    edges,
    anchors,
    receipts,
    rank_assets,
    stuck_loops: { checked_at: now, stuck: false, count: 0, critical_count: 0, high_count: 0, patterns: [] },
    coverage: {
      total_assets: assets.length,
      in_scope_assets: assets.length,
      covered_assets: 3,
      in_progress_assets: 1,
      flagged_assets: 2,
      unexplored_assets: 0,
      coverage_pct: 83,
    },
    approvals,
    counts: { pending: 1, approved: 0, rejected: 0, expired: 0, consumed: 0 },
    brakes,
  };
}

export function createGraphStudioController(ctx) {
  const { $, esc, t, state, apiGet, apiPost, toast } = ctx;
  let activeTab = 'map';
  let loaded = false;
  let selectedId = null;
  let selectedLayer = null;
  let distilledText = '';
  let blastResult = null;
  let demoData = null;

  const gState = {
    mission_id: null,
    missions: [],
    assets: [],
    asset_edges: [],
    nodes: [],
    edges: [],
    anchors: [],
    receipts: [],
    rank_assets: [],
    stuck_loops: { stuck: false, count: 0, patterns: [] },
    coverage: { total_assets: 0, in_scope_assets: 0, covered_assets: 0, in_progress_assets: 0, flagged_assets: 0, unexplored_assets: 0, coverage_pct: 0 },
    approvals: [],
    counts: { pending: 0, approved: 0, rejected: 0, expired: 0, consumed: 0 },
    brakes: [],
  };

  function ensureDemo() {
    if (!demoData) demoData = buildStaticGraphDemo();
    return demoData;
  }

  function ensureShellInjected() {
    const views = $('.views');
    if (views && !$('#view-graph')) {
      const sec = document.createElement('section');
      sec.className = 'view';
      sec.id = 'view-graph';
      sec.dataset.viewPanel = 'graph';
      sec.setAttribute('aria-labelledby', 'viewTitle');
      sec.innerHTML = '<div id="graphStudioRoot"></div>';
      const sys = $('#view-system');
      if (sys) views.insertBefore(sec, sys);
      else views.appendChild(sec);
    }
  }

  function updateNavBadge(overviewData = null) {
    const badge = $('#navGraphCount');
    if (!badge) return;
    const pending = overviewData?.approvals?.pending ?? gState.counts?.pending ?? 0;
    const activeIntents = gState.nodes.filter((n) => n.kind === 'intent' && ['open', 'claimed'].includes(n.status)).length;
    badge.textContent = String(pending > 0 ? pending : activeIntents);
    badge.classList.toggle('accent', pending > 0);
  }

  async function loadGraphData() {
    ensureShellInjected();
    if (state.demo) {
      const d = ensureDemo();
      Object.assign(gState, d);
      loaded = true;
      updateNavBadge();
      render();
      return;
    }
    try {
      const mQ = gState.mission_id ? `?mission_id=${encodeURIComponent(gState.mission_id)}` : '';
      const [graphRes, aprRes, rankRes, stuckRes] = await Promise.all([
        apiGet(`/api/graph/overview${mQ}`),
        apiGet('/api/approvals?limit=40'),
        apiGet('/api/graph/rank?limit=12'),
        apiGet('/api/graph/stuck'),
      ]);
      gState.mission_id = graphRes.mission_id || null;
      gState.missions = graphRes.missions || [];
      gState.assets = graphRes.assets || [];
      gState.asset_edges = graphRes.asset_edges || [];
      gState.nodes = graphRes.nodes || [];
      gState.edges = graphRes.edges || [];
      gState.anchors = graphRes.anchors || [];
      gState.receipts = graphRes.receipts || [];
      gState.coverage = graphRes.coverage || gState.coverage;
      gState.approvals = aprRes.approvals || [];
      gState.counts = aprRes.counts || gState.counts;
      gState.brakes = aprRes.brakes || [];
      gState.rank_assets = rankRes.assets || [];
      gState.stuck_loops = stuckRes || gState.stuck_loops;
      loaded = true;
      updateNavBadge();
      render();
    } catch (err) {
      toast(err.message);
    }
  }

  function covColor(status) {
    if (status === 'flagged') return '#fb7185';
    if (status === 'covered') return '#34d399';
    if (status === 'in_progress') return '#fbbf24';
    return '#64748b';
  }

  function nodeColor(kind, status) {
    if (kind === 'finding' && status === 'verified') return '#34d399';
    if (kind === 'finding') return '#fb7185';
    if (kind === 'goal' && status === 'achieved') return '#34d399';
    if (kind === 'goal') return '#818cf8';
    if (kind === 'intent' && status === 'claimed') return '#fbbf24';
    if (kind === 'intent' && status === 'completed') return '#34d399';
    if (kind === 'intent') return '#38bdf8';
    return '#a78bfa';
  }

  function blastImpactedSet() {
    const set = new Set();
    if (!blastResult) return set;
    for (const grp of [blastResult.targets, blastResult.direct_dependents, blastResult.transitive_dependents, blastResult.affected_endpoints, blastResult.affected_tables, blastResult.required_tests]) {
      for (const a of (grp || [])) set.add(a.asset_id);
    }
    return set;
  }

  function renderDualGraphSvg() {
    const assets = gState.assets.slice(0, 12);
    const nodes = gState.nodes.slice(0, 12);
    const width = 920;
    const height = 310;
    const assetPos = new Map();
    const nodePos = new Map();
    const impacted = blastImpactedSet();

    assets.forEach((a, i) => {
      const x = 60 + ((i + 0.5) * (width - 120)) / Math.max(1, assets.length);
      assetPos.set(a.asset_id, { x, y: 74, item: a });
    });
    nodes.forEach((n, i) => {
      const x = 60 + ((i + 0.5) * (width - 120)) / Math.max(1, nodes.length);
      nodePos.set(n.node_id, { x, y: 236, item: n });
    });

    const anchorLines = gState.anchors.map((anc) => {
      const np = nodePos.get(anc.node_id);
      const ap = assetPos.get(anc.asset_id);
      if (!np || !ap) return '';
      return `<line x1="${np.x.toFixed(1)}" y1="${np.y - 16}" x2="${ap.x.toFixed(1)}" y2="${ap.y + 16}" stroke="#38bdf8" stroke-opacity="0.45" stroke-width="1.5" stroke-dasharray="4 4" />`;
    }).join('');

    const expLines = gState.edges.map((ed) => {
      const fp = nodePos.get(ed.from_node_id);
      const tp = nodePos.get(ed.to_node_id);
      if (!fp || !tp) return '';
      const midX = (fp.x + tp.x) / 2;
      const arcY = Math.min(fp.y, tp.y) - 34;
      return `<path d="M ${fp.x.toFixed(1)} ${fp.y - 12} Q ${midX.toFixed(1)} ${arcY.toFixed(1)} ${tp.x.toFixed(1)} ${tp.y - 12}" fill="none" stroke="#818cf8" stroke-opacity="0.55" stroke-width="1.5" />`;
    }).join('');

    const assetCircles = assets.map((a) => {
      const p = assetPos.get(a.asset_id);
      const col = covColor(a.coverage_status);
      const isSel = selectedLayer === 'asset' && selectedId === a.asset_id;
      const isBlast = impacted.has(a.asset_id);
      return `<g class="graph-node-hit" data-graph-select="asset:${esc(a.asset_id)}" style="cursor:pointer">`
        + (isBlast ? `<circle cx="${p.x.toFixed(1)}" cy="${p.y}" r="20" fill="none" stroke="#f59e0b" stroke-width="1.6" stroke-dasharray="3 3" />` : '')
        + `<circle cx="${p.x.toFixed(1)}" cy="${p.y}" r="${isSel ? 17 : 13}" fill="${col}" fill-opacity="0.22" stroke="${col}" stroke-width="${isSel ? 2.6 : 1.6}" />`
        + `<text x="${p.x.toFixed(1)}" y="${p.y + 3}" text-anchor="middle" font-size="9" fill="currentColor" font-family="monospace">${esc(a.kind.slice(0, 4))}</text>`
        + `<text x="${p.x.toFixed(1)}" y="${p.y + 28}" text-anchor="middle" font-size="10" fill="currentColor">${esc(String(a.name || '').slice(0, 14))}</text>`
        + `</g>`;
    }).join('');

    const nodeCircles = nodes.map((n) => {
      const p = nodePos.get(n.node_id);
      const col = nodeColor(n.kind, n.status);
      const isSel = selectedLayer === 'node' && selectedId === n.node_id;
      return `<g class="graph-node-hit" data-graph-select="node:${esc(n.node_id)}" style="cursor:pointer">`
        + `<rect x="${(p.x - 42).toFixed(1)}" y="${p.y - 15}" width="84" height="30" rx="8" fill="${col}" fill-opacity="0.18" stroke="${col}" stroke-width="${isSel ? 2.5 : 1.5}" />`
        + `<text x="${p.x.toFixed(1)}" y="${p.y - 1}" text-anchor="middle" font-size="9" font-weight="700" fill="${col}">${esc(n.kind)}:${esc(n.status)}</text>`
        + `<text x="${p.x.toFixed(1)}" y="${p.y + 10}" text-anchor="middle" font-size="9.5" fill="currentColor">${esc(String(n.title || '').slice(0, 13))}</text>`
        + `</g>`;
    }).join('');

    return `
      <div class="graph-svg-wrap">
        <svg class="graph-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Dual-Graph Topology">
          <rect x="12" y="12" width="${width - 24}" height="122" rx="10" fill="rgba(148,163,184,0.06)" stroke="rgba(148,163,184,0.2)" />
          <text x="24" y="31" font-size="10.5" font-weight="700" fill="currentColor" opacity="0.72">${esc(t('graph.assetLane'))}</text>
          <rect x="12" y="168" width="${width - 24}" height="130" rx="10" fill="rgba(99,102,241,0.06)" stroke="rgba(99,102,241,0.22)" />
          <text x="24" y="187" font-size="10.5" font-weight="700" fill="currentColor" opacity="0.72">${esc(t('graph.expLane'))}</text>
          ${anchorLines}
          ${expLines}
          ${assetCircles}
          ${nodeCircles}
        </svg>
      </div>`;
  }

  function renderInspector() {
    if (!selectedId || !selectedLayer) {
      return `<div class="graph-inspector meta">${esc(t('graph.inspectorIdle'))}</div>`;
    }
    if (selectedLayer === 'asset') {
      const asset = gState.assets.find((a) => a.asset_id === selectedId);
      if (!asset) return `<div class="graph-inspector meta">${esc(t('graph.inspectorIdle'))}</div>`;
      const linkedAnchors = gState.anchors.filter((a) => a.asset_id === asset.asset_id);
      const linkedReceipts = gState.receipts.filter((r) => r.asset_id === asset.asset_id);
      const ranked = gState.rank_assets.find((r) => r.asset_id === asset.asset_id);
      const exportsList = ranked?.exports?.length ? ranked.exports : (asset.meta?.exports || []);
      return `
        <div class="graph-inspector">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
            <strong>[${esc(asset.kind)}] ${esc(asset.name)}</strong>
            <div style="display:flex;gap:6px;align-items:center">
              ${ranked ? `<span class="pill subtle">PageRank ${esc(String(ranked.rank_score))}</span>` : ''}
              <span class="pill ${asset.coverage_status === 'covered' ? 'ok' : (asset.coverage_status === 'flagged' ? 'err' : 'demo')}">${esc(asset.coverage_status || 'unexplored')}</span>
              <button type="button" class="btn cyan sm" data-gr-blast="${esc(asset.asset_id)}">Analyze Blast Radius</button>
            </div>
          </div>
          <div class="meta mono" style="margin-top:4px">${esc(asset.asset_id)} | ${esc(asset.ref_path || '.')} | scope=${esc(asset.scope_status)}</div>
          ${exportsList.length ? `<div class="meta" style="margin-top:6px">Exports: ${exportsList.slice(0, 8).map((s) => `<span class="pill subtle mono">${esc(s)}</span>`).join(' ')}</div>` : ''}
          <div class="meta" style="margin-top:6px">Anchored Exploration Nodes: ${linkedAnchors.length} | Direct Receipts: ${linkedReceipts.length}</div>
        </div>`;
    }
    const node = gState.nodes.find((n) => n.node_id === selectedId);
    if (!node) return `<div class="graph-inspector meta">${esc(t('graph.inspectorIdle'))}</div>`;
    const ancs = gState.anchors.filter((a) => a.node_id === node.node_id);
    const rcps = gState.receipts.filter((r) => r.node_id === node.node_id || r.receipt_id === node.verified_receipt_id);
    return `
      <div class="graph-inspector">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>[${esc(node.kind)}] ${esc(node.title)}</strong>
          <span class="pill ${node.status === 'verified' || node.status === 'completed' || node.status === 'achieved' ? 'ok' : 'demo'}">${esc(node.status)}${node.owner_agent ? ` @ ${esc(node.owner_agent)}` : ''}</span>
        </div>
        <div class="meta mono" style="margin-top:4px">${esc(node.node_id)} | mission=${esc(node.mission_id)} | p${esc(String(node.priority))} | ${esc(node.severity)}</div>
        ${node.detail ? `<p style="margin:6px 0 0;font-size:12.5px">${esc(node.detail)}</p>` : ''}
        <div class="meta" style="margin-top:6px">Anchored Assets: ${ancs.length} | Linked Receipts: ${rcps.length}${node.verified_receipt_id ? ` | Verified by <code>${esc(node.verified_receipt_id)}</code>` : ''}</div>
      </div>`;
  }

  function renderBlastPanel() {
    if (!blastResult) return '';
    return `
      <div class="graph-inspector" style="border-color:color-mix(in srgb, var(--amber, #f59e0b) 45%, transparent)">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>Blast Radius Impact (${esc((blastResult.targets || []).map((x) => x.ref_path || x.name).join(', '))})</strong>
          <span class="pill ${blastResult.blast_risk_level === 'critical' || blastResult.blast_risk_level === 'high' ? 'err' : 'demo'}">risk=${esc(blastResult.blast_risk_level)} | impacted=${esc(String(blastResult.total_impacted))}</span>
        </div>
        <div class="meta" style="margin-top:6px">
          Direct Dependents (${(blastResult.direct_dependents || []).length}): ${(blastResult.direct_dependents || []).map((a) => `<code>${esc(a.ref_path || a.name)}</code>`).join(', ') || 'none'}
          | Transitive (${(blastResult.transitive_dependents || []).length})
        </div>
        <div class="meta" style="margin-top:4px">
          Endpoints (${(blastResult.affected_endpoints || []).length}): ${(blastResult.affected_endpoints || []).map((a) => `<code>${esc(a.name)}</code>`).join(', ') || 'none'}
          | Tables (${(blastResult.affected_tables || []).length}): ${(blastResult.affected_tables || []).map((a) => `<code>${esc(a.name)}</code>`).join(', ') || 'none'}
          | Required Tests (${(blastResult.required_tests || []).length}): ${(blastResult.required_tests || []).map((a) => `<code>${esc(a.ref_path || a.name)}</code>`).join(', ') || 'none'}
        </div>
      </div>`;
  }

  function render() {
    ensureShellInjected();
    const root = $('#graphStudioRoot');
    if (!root) return;

    const cov = gState.coverage || {};
    const activeIntents = gState.nodes.filter((n) => n.kind === 'intent' && ['open', 'claimed'].includes(n.status));
    const verifiedFindings = gState.nodes.filter((n) => n.kind === 'finding' && n.status === 'verified');
    const pendingApprovals = gState.approvals.filter((a) => a.status === 'pending');
    const stuck = gState.stuck_loops || { stuck: false, count: 0, patterns: [] };

    let body = '';
    if (activeTab === 'map') {
      body = `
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
    } else if (activeTab === 'frontier') {
      const intents = gState.nodes.filter((n) => n.kind === 'intent');
      const findings = gState.nodes.filter((n) => n.kind !== 'intent');
      body = `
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
    } else {
      body = `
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

    root.innerHTML = `
      <section class="panel">
        <div class="panel-head">
          <div><h2>${esc(t('graph.title'))}</h2><p>${esc(t('graph.sub'))}</p></div>
        </div>
        <div class="studio-kpi-row" style="margin-bottom:12px">
          <div class="self-stat"><span class="self-stat-label">${esc(t('graph.kpiAssets'))}</span><span class="self-stat-value">${esc(String(cov.total_assets || 0))}</span></div>
          <div class="self-stat"><span class="self-stat-label">${esc(t('graph.kpiCoverage'))}</span><span class="self-stat-value">${esc(String(cov.coverage_pct || 0))}%</span></div>
          <div class="self-stat"><span class="self-stat-label">${esc(t('graph.kpiIntents'))}</span><span class="self-stat-value">${esc(String(activeIntents.length))}</span></div>
          <div class="self-stat"><span class="self-stat-label">${esc(t('graph.kpiVerified'))}</span><span class="self-stat-value">${esc(String(verifiedFindings.length))}</span></div>
          <div class="self-stat"><span class="self-stat-label">${esc(t('graph.kpiPending'))}</span><span class="self-stat-value">${esc(String(pendingApprovals.length))}</span></div>
          <div class="self-stat"><span class="self-stat-label">${esc(t('graph.kpiStuck'))}</span><span class="self-stat-value">${esc(String(stuck.count || 0))}</span></div>
        </div>
        <div class="tabs" role="tablist" style="margin-bottom:12px">
          <button type="button" role="tab" aria-selected="${activeTab === 'map'}" class="tab-btn ${activeTab === 'map' ? 'active' : ''}" data-gr-tab="map">${esc(t('graph.tabMap'))}</button>
          <button type="button" role="tab" aria-selected="${activeTab === 'frontier'}" class="tab-btn ${activeTab === 'frontier' ? 'active' : ''}" data-gr-tab="frontier">${esc(t('graph.tabFrontier'))}</button>
          <button type="button" role="tab" aria-selected="${activeTab === 'gates'}" class="tab-btn ${activeTab === 'gates' ? 'active' : ''}" data-gr-tab="gates">${esc(t('graph.tabGates'))} <span class="pill">${pendingApprovals.length}</span></button>
        </div>
        <div role="tabpanel">${body}</div>
      </section>`;
  }

  function bindEvents() {
    document.addEventListener('change', (ev) => {
      const sel = ev.target?.closest?.('#grMissionSelect');
      if (sel) {
        gState.mission_id = sel.value || null;
        if (!state.demo) loadGraphData();
      }
    });

    document.addEventListener('click', async (ev) => {
      const target = ev.target;
      if (!(target instanceof Element)) return;

      const tabBtn = target.closest('[data-gr-tab]');
      if (tabBtn) {
        activeTab = tabBtn.getAttribute('data-gr-tab') || 'map';
        render();
        return;
      }

      const selHit = target.closest('[data-graph-select]');
      if (selHit) {
        const [layer, ...rest] = String(selHit.getAttribute('data-graph-select') || '').split(':');
        selectedLayer = layer;
        selectedId = rest.join(':');
        render();
        return;
      }

      const blastBtn = target.closest('[data-gr-blast]');
      if (blastBtn) {
        const assetId = blastBtn.getAttribute('data-gr-blast');
        if (state.demo) {
          const targetObj = gState.assets.find((a) => a.asset_id === assetId);
          blastResult = {
            targets: targetObj ? [targetObj] : [],
            direct_dependents: gState.assets.filter((a) => a.asset_id !== assetId && a.kind === 'module').slice(0, 1),
            transitive_dependents: [],
            affected_endpoints: gState.assets.filter((a) => a.kind === 'endpoint'),
            affected_tables: gState.assets.filter((a) => a.kind === 'table'),
            required_tests: gState.assets.filter((a) => a.kind === 'test'),
            total_impacted: 3,
            blast_risk_level: 'medium',
          };
          render();
          return;
        }
        try {
          blastResult = await apiPost('/api/graph/blast-radius', { target_assets: [assetId] });
          render();
        } catch (err) { toast(err.message); }
        return;
      }

      if (target.closest('#btnGrRefresh')) {
        await loadGraphData();
        return;
      }

      if (target.closest('#btnGrScan')) {
        if (state.demo) {
          toast('Static demo preview: scanned 14 engineering assets.');
          return;
        }
        try {
          const dir = ($('#grScanDir')?.value || '').trim();
          const res = await apiPost('/api/graph/scan-assets', dir ? { project_dir: dir } : {});
          toast(`Scanned ${res.scanned_files} files (${res.assets_upserted} assets, ${res.import_edges_linked || 0} import/test edges)`);
          await loadGraphData();
        } catch (err) { toast(err.message); }
        return;
      }

      if (target.closest('#btnGrDistill')) {
        if (state.demo) {
          distilledText = `[Dual-Graph Distilled Context | mission=${gState.mission_id}]\n- Asset Coverage: ${gState.coverage.coverage_pct}%\n- Key Structural Assets (PageRank):\n  * module:src/db.mjs (rank=0.3421) [exports: openHubDb, logEvent, parseTaskRow]`;
          render();
          return;
        }
        try {
          const q = gState.mission_id ? `?mission_id=${encodeURIComponent(gState.mission_id)}` : '';
          const res = await apiGet(`/api/graph/distill${q}`);
          distilledText = res.markdown || '';
          render();
        } catch (err) { toast(err.message); }
        return;
      }

      if (target.closest('#btnGrAddNode')) {
        const kind = $('#grNodeKind')?.value || 'intent';
        const title = ($('#grNodeTitle')?.value || '').trim();
        const detail = ($('#grNodeDetail')?.value || '').trim();
        if (!title) return toast('Title is required');
        if (state.demo) {
          const d = ensureDemo();
          d.nodes.push({ node_id: `exp_demo_${Date.now().toString(36)}`, mission_id: d.mission_id, project: 'collab-hub', kind, title, detail, status: kind === 'finding' ? 'hypothesis' : 'open', priority: 60, severity: 'info' });
          Object.assign(gState, d);
          render();
          return;
        }
        try {
          const mId = gState.mission_id || `mis_${Date.now().toString(36)}`;
          gState.mission_id = mId;
          await apiPost('/api/graph/nodes', { action: 'upsert', mission_id: mId, kind, title, detail });
          toast(`Added ${kind} node`);
          await loadGraphData();
        } catch (err) { toast(err.message); }
        return;
      }

      const claimBtn = target.closest('[data-gr-claim]');
      if (claimBtn) {
        const nodeId = claimBtn.getAttribute('data-gr-claim');
        if (state.demo) {
          const d = ensureDemo();
          const hit = d.nodes.find((n) => n.node_id === nodeId);
          if (hit) { hit.status = 'claimed'; hit.owner_agent = 'codex'; }
          Object.assign(gState, d);
          render();
          return;
        }
        try {
          await apiPost('/api/graph/nodes', { action: 'claim_intent', node_id: nodeId, owner_agent: 'operator' });
          await loadGraphData();
        } catch (err) { toast(err.message); }
        return;
      }

      const compBtn = target.closest('[data-gr-complete]');
      if (compBtn) {
        const nodeId = compBtn.getAttribute('data-gr-complete');
        if (state.demo) {
          const d = ensureDemo();
          const hit = d.nodes.find((n) => n.node_id === nodeId);
          if (hit) hit.status = 'completed';
          Object.assign(gState, d);
          render();
          return;
        }
        try {
          await apiPost('/api/graph/nodes', { action: 'complete_intent', node_id: nodeId, owner_agent: 'operator', outcome_summary: 'Completed from Graph Studio' });
          await loadGraphData();
        } catch (err) { toast(err.message); }
        return;
      }

      if (target.closest('#btnGrAddReceipt')) {
        const kind = $('#grRcpKind')?.value || 'test_run';
        const summary = ($('#grRcpSummary')?.value || '').trim();
        const payloadText = ($('#grRcpPayload')?.value || '').trim();
        if (!summary) return toast('Summary is required');
        if (state.demo) {
          const d = ensureDemo();
          d.receipts.unshift({ receipt_id: `rcp_demo_${Date.now().toString(36)}`, mission_id: d.mission_id, kind, summary, payload_sha256: 'demo1234567890abcdef', payload_text: payloadText });
          Object.assign(gState, d);
          render();
          return;
        }
        try {
          await apiPost('/api/evidence', { action: 'record', mission_id: gState.mission_id, kind, summary, payload_text: payloadText });
          toast('Evidence receipt recorded');
          await loadGraphData();
        } catch (err) { toast(err.message); }
        return;
      }

      const verBtn = target.closest('[data-gr-verify]');
      if (verBtn) {
        const findingNodeId = verBtn.getAttribute('data-gr-verify');
        const selEl = verBtn.parentElement?.querySelector?.('[data-gr-rcp-select]');
        const receiptId = selEl?.value || verBtn.getAttribute('data-gr-rcp');
        if (state.demo) {
          const d = ensureDemo();
          const fn = d.nodes.find((n) => n.node_id === findingNodeId);
          if (fn) { fn.status = 'verified'; fn.verified_receipt_id = receiptId; }
          Object.assign(gState, d);
          render();
          return;
        }
        try {
          await apiPost('/api/evidence', { action: 'verify_finding', finding_node_id: findingNodeId, receipt_id: receiptId });
          toast('Finding verified with SHA-256 receipt');
          await loadGraphData();
        } catch (err) { toast(err.message); }
        return;
      }

      const resumeBtn = target.closest('[data-gr-resume]');
      if (resumeBtn) {
        const approvalId = resumeBtn.getAttribute('data-gr-resume');
        if (state.demo) {
          const d = ensureDemo();
          const ap = d.approvals.find((a) => a.approval_id === approvalId);
          if (ap) ap.status = 'consumed';
          d.counts.pending = d.approvals.filter((a) => a.status === 'pending').length;
          Object.assign(gState, d);
          updateNavBadge();
          toast('Static demo preview: approved & resumed suspended dispatch.');
          render();
          return;
        }
        try {
          const res = await apiPost('/api/approvals/resume', { approval_id: approvalId, decided_by: 'operator' });
          if (res?.code === 'APPROVAL_REQUIRED' || res?.ok === false) {
            toast(res.error || 'Secondary approval required — check Pending Approvals', 'warn');
            await loadGraphData();
            return;
          }
          toast('Approved & resumed suspended execution');
          await loadGraphData();
        } catch (err) { toast(err.message); }
        return;
      }

      const resumeApprBtn = target.closest('[data-gr-resume-approved]');
      if (resumeApprBtn) {
        const approvalId = resumeApprBtn.getAttribute('data-gr-resume-approved');
        if (state.demo) {
          const d = ensureDemo();
          const ap = d.approvals.find((a) => a.approval_id === approvalId);
          if (ap) ap.status = 'consumed';
          Object.assign(gState, d);
          updateNavBadge();
          toast('Static demo preview: resumed approved execution.');
          render();
          return;
        }
        try {
          const res = await apiPost('/api/approvals/resume', { approval_id: approvalId, decided_by: 'operator', allow_already_approved: true });
          if (res?.code === 'APPROVAL_REQUIRED' || res?.ok === false) {
            toast(res.error || 'Secondary approval required — check Pending Approvals', 'warn');
            await loadGraphData();
            return;
          }
          toast('Resumed approved execution');
          await loadGraphData();
        } catch (err) { toast(err.message); }
        return;
      }

      const decBtn = target.closest('[data-gr-decide]');
      if (decBtn) {
        const [decision, ...rest] = String(decBtn.getAttribute('data-gr-decide') || '').split(':');
        const approvalId = rest.join(':');
        if (state.demo) {
          const d = ensureDemo();
          const ap = d.approvals.find((a) => a.approval_id === approvalId);
          if (ap) ap.status = decision === 'approve' ? 'approved' : 'rejected';
          d.counts.pending = d.approvals.filter((a) => a.status === 'pending').length;
          Object.assign(gState, d);
          updateNavBadge();
          render();
          return;
        }
        try {
          await apiPost('/api/approvals/decide', { approval_id: approvalId, decision, decided_by: 'operator' });
          toast(`Approval ${decision}d`);
          await loadGraphData();
        } catch (err) { toast(err.message); }
        return;
      }

      if (target.closest('#btnGrSaveBrake')) {
        const name = ($('#grBrkName')?.value || '').trim();
        const kind = $('#grBrkKind')?.value || 'risk_gate';
        const targetPattern = ($('#grBrkPattern')?.value || '*').trim();
        const rawThresh = $('#grBrkThreshold')?.value;
        const threshold = rawThresh ? Number(rawThresh) : null;
        const effect = $('#grBrkEffect')?.value || 'require_approval';
        if (!name) return toast('Brake name is required');
        if (state.demo) {
          const d = ensureDemo();
          d.brakes.unshift({ brake_id: `brk_demo_${Date.now().toString(36)}`, name, kind, target_pattern: targetPattern, threshold, effect, enabled: true });
          Object.assign(gState, d);
          render();
          return;
        }
        try {
          await apiPost('/api/approvals/brakes', { name, kind, target_pattern: targetPattern, threshold, effect });
          toast(`Saved brake "${name}"`);
          await loadGraphData();
        } catch (err) { toast(err.message); }
        return;
      }

      const delBrk = target.closest('[data-gr-del-brake]');
      if (delBrk) {
        const brakeId = delBrk.getAttribute('data-gr-del-brake');
        if (state.demo) {
          const d = ensureDemo();
          d.brakes = d.brakes.filter((b) => b.brake_id !== brakeId);
          Object.assign(gState, d);
          render();
          return;
        }
        try {
          await apiPost('/api/approvals/brakes/delete', { brake_id: brakeId });
          toast('Brake deleted');
          await loadGraphData();
        } catch (err) { toast(err.message); }
      }
    });
  }

  return {
    bindEvents,
    onViewEnter(key) {
      if (key === 'graph') {
        if (!loaded || !state.demo) loadGraphData();
        else render();
      }
    },
    renderOverviewData(data) {
      updateNavBadge(data);
    },
    onLanguageChanged() {
      if (state.view === 'graph') render();
    },
  };
}
