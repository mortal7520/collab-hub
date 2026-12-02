---
name: "CollabHub v6.0 Design System"
preset: "precision-engineering-workbench"
colors:
  background: "#F4F5F7"
  surface: "#FFFFFF"
  surface-subtle: "#EEF1F5"
  surface-elevated: "#FFFFFF"
  ink: "#0F172A"
  secondary: "#475569"
  muted: "#64748B"
  accent: "#0EA5E9"
  accent-active: "#0284C7"
  on-accent: "#FFFFFF"
  status-ok: "#10B981"
  status-warn: "#F59E0B"
  status-err: "#EF4444"
  status-info: "#0EA5E9"
  border: "rgba(15, 23, 42, 0.10)"
  border-strong: "rgba(15, 23, 42, 0.18)"
  dark-background: "#0B0E14"
  dark-surface: "#12161F"
  dark-surface-subtle: "#161B26"
  dark-ink: "#F1F5F9"
  dark-muted: "#94A3B8"
  dark-accent: "#38BDF8"
  dark-border: "rgba(255, 255, 255, 0.10)"
typography:
  display: "-apple-system, BlinkMacSystemFont, Inter, PingFang SC, Microsoft YaHei UI, sans-serif"
  body: "-apple-system, BlinkMacSystemFont, Inter, PingFang SC, Microsoft YaHei UI, sans-serif"
  mono: "JetBrains Mono, Cascadia Mono, ui-monospace, monospace"
rounded:
  sm: "6px"
  md: "10px"
  lg: "12px"
  xl: "16px"
spacing:
  xs: "6px"
  sm: "12px"
  md: "18px"
  lg: "28px"
  xl: "40px"
---

# DESIGN.md - CollabHub v6.0 (Diff-First Engineering & AI Management Workbench)

## Visual Direction

CollabHub v6.0 pairs an Alabaster engineering workbench (`#F4F5F7` canvas, `#FFFFFF` structured panes, hairline borders `rgba(15,23,42,0.10)`, Sapphire `#0EA5E9` accents, Emerald `#10B981` pass states, Rose `#EF4444` blocks) with an Obsidian dark twin (`#0B0E14` / `#12161F` / `#38BDF8`). First paint centers directly on real worktree code diffs rather than decorative diagrams, with `Ctrl+G` switching into the off-thread MIT `@dagrejs/dagre` Web Worker Spatial Topology, 1-2 Hop Blast Radius, and Collision DSM.

## 5-Workspace Information Architecture

1. **Today (`today`)**: 3-pane resizable Diff-First Workbench (`AttentionRail` | `DiffReviewPane` with offline `@pierre/diffs` Shiki diffs using curated `github-light`/`github-dark` themes | collapsible `LiveConsoleDock` (`Logs`, `Steps`, `Trace & Fork`, `Events`) | 5-state `ContextualInspector`), plus `Ctrl+G` Spatial Topology (`Live Topology` | `Blast Radius` | `Collision DSM`).
2. **Tasks (`tasks`)**: Searchable task ledger (`List` | `@xyflow/react` DAG `Flow` | Shared `Rooms & Locks`) with slide-over `TaskDrawer`.
3. **Code (`code`)**: Active isolated Git worktrees, speculative `git merge-tree` Pre-Flight status + serialized Merge Queue (`require_verified: true`), embedded `DiffReviewPane`, and 60fps HiDPI Canvas2D `d3-force` + `d3-quadtree` AST constellation graph (`CodeStarGraph`).
4. **Studio (`studio`)**: Cost & Token Sankey (`d3-sankey` + reactive SVG charts), MCP Context Budget (`<=30` threshold), Skills & Rules Parity (`d3-hierarchy` collapsible tree), Governed Memory Freshness, Deliverable Quality Audit, Self-Evolution, and Headroom Context Compressor.
5. **AI Govern (`govern`)**: Progressive 3-Tier AI Management OS (`1-3` / `4-30` / `30-3,000` logical agents), Problem-Worthiness Gate, Global Fleet Pause, Constitutional Never-Do Charter, 1% Escalation Storm Cluster Inbox, 3-Tier Institution Compiler (`L1 > L2 > L3`), HiDPI Canvas2D 3,000-Agent Cluster Minimap + ACP/AG-UI/MCP/A2A Convergence, Blind-Room Arena with 4-Tier Truth Ladder (`T0 > T1 > T2 > T3`), File-Handoff War Rooms, Event-First Budgeted Routines, Safe Declarative Outcome Microapps, and Prompt Cache Hit Flamegraph.

## Quality & Security Rules

- Strict CSP (`default-src 'self'`, `script-src 'self'`, `worker-src 'self' blob:`, `base-uri 'none'`, `frame-ancestors 'none'`) with zero external font or script CDN calls.
- Zero middle-dot separators (`U+00B7` / `U+30FB`) and zero `rounded-full` pill spam across `web/src/` (`ui_anti_slop = 100`).
- Strict bundle size ceiling: `public/dist/` `<= 3.5 MiB` raw (`v6.0.0` achieves `2.76 MiB` raw / `0.53 MiB` Brotli / `0.56 MiB` Zstd, `-68.2%` vs `v5.0.0`), 100% OSI Permissive frontend dependencies (zero `EPL-2.0` `elkjs`).
- Respect `prefers-reduced-motion` across all CSS transitions, SVG dash flow, pulse, and shimmer animations.
