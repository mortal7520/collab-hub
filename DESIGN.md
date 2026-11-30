---
name: "CollabHub v4.0 Design System"
preset: "linear-monochrome-obsidian"
colors:
  background: "#09090B"
  surface: "#111114"
  surface-elevated: "#18181C"
  primary: "#F4F4F5"
  on-primary: "#09090B"
  secondary: "#A1A1AA"
  tertiary: "#71717A"
  accent: "#5E6AD2"
  status-working: "#F59E0B"
  status-ok: "#10B981"
  status-urgent: "#EF4444"
  status-info: "#38BDF8"
  border: "rgba(255, 255, 255, 0.085)"
  light-background: "#FFFFFF"
  light-surface: "#FAFAFA"
  light-primary: "#09090B"
typography:
  display: "Inter"
  body: "Inter"
  mono: "JetBrains Mono"
rounded:
  sm: "4px"
  md: "6px"
  lg: "10px"
  xl: "12px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "36px"
---

# DESIGN.md - CollabHub v4.0 (Monochrome Spatial Workbench)

## Overview

CollabHub v4.0 pairs a neutral monochrome Obsidian dark surface (`#09090B` / `#111114` / `#18181C`) and Alabaster light twin (`#FFFFFF` / `#FAFAFA`) with lazy-loaded visual diagrams built on React 19, Vite 6, and Tailwind CSS v4. Chromatic color is reserved strictly for operational states (emerald pass/idle, amber active, red blocking gate/collision) and data encoding inside charts.

## Visual Architecture & 5 Rendering Engines

1. **Summary & Mindmaps**: `@antv/infographic` (structural fleet summary cards with instant text fallback) and `markmap-lib` + `markmap-view` (collapsible knowledge and skills mindmaps).
2. **Telemetry & Budgets**: Apache `echarts` (Token & Cache Flow Sankey, 4-week calendar activity heatmap, parallel execution Gantt timeline, agent reliability bars, per-server MCP schema budget bars).
3. **Interactive DAG Workflow Canvas**: `@xyflow/react` (zoomable/draggable multi-agent task graph with live typed handoff validation badges directly on edges).
4. **Code Star Graph**: `@antv/g6` v5 (Obsidian-style asset dependency topology sized by PageRank, Blast Radius neighbor inspector, and red halos on cross-worktree semantic collisions).
5. **Local Architecture Whiteboard & Declarative Cards**: Offline `@excalidraw/excalidraw` serving fonts and icons strictly from local `/excalidraw-assets/` and persisting scenes to Artifact Vault, plus an allowlisted `GenerativeCard` JSON renderer.

## Motion & Interaction Rules

- Global `Ctrl+K` / `Cmd+K` command menu (`cmdk`) snaps open at `0ms`; slide-over task drawers (`TaskDrawer` / `DetailDrawer`) use clean easing under `220ms`; numeric counters interpolate smoothly without layout shift.
- Theme swaps wrap root changes with `.theme-switching` across two animation frames so theme toggles never flash mismatched transitions.
- Full support for `@media (prefers-reduced-motion: reduce)`.

## Accessibility & Anti-Slop Constraints

- Zero external font/script CDNs at runtime (`script-src 'self'`, `base-uri 'none'`, `frame-ancestors 'none'`).
- Zero middle-dot (`\u00b7`) separators across navigation, headers, cards, diagrams, or copy.
- Destructive worktree merges and running task cancellations require an explicit `ConfirmModal` confirmation dialog before calling write endpoints.
