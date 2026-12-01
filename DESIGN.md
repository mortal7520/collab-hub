---
name: "CollabHub v4.1 Design System"
preset: "spatial-live-canvas"
colors:
  background: "#F4F5F7"
  surface: "rgba(255, 255, 255, 0.90)"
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
  dark-surface: "rgba(18, 22, 31, 0.88)"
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
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
spacing:
  xs: "6px"
  sm: "12px"
  md: "18px"
  lg: "28px"
  xl: "40px"
---

# DESIGN.md - CollabHub v4.1 (Spatial Live Canvas)

## Visual Direction

CollabHub uses an architectural dot-grid Spatial Live Canvas (`#F4F5F7` canvas with `rgba(15,23,42,0.11)` dots, frosted glass `rgba(255,255,255,0.90)` cards, Sapphire `#0EA5E9` animated signal flow, Emerald `#10B981` verified completions, and Rose `#EF4444` blocking approvals), paired with a Midnight Slate dark twin (`#0B0E14` / `rgba(18,22,31,0.88)` / `#38BDF8`). Instead of dry plain text lists on first paint, users see live animated topology wires connecting the orchestration hub, 5 assistant nodes, and the speculative merge gate, alongside a floating action dock and a live steering inspector.

## 4-Workspace Information Architecture

1. **Live Canvas (`today`)**: Full-width spatial pipeline topology (`助手实时流`) with instant toggle to 1-hop `模块波及面` dependency impact cards, floating **"等你拍板"** decision dock underneath, and live **"节点实时详情 + 中途递纸条"** inspector panel on the right.
2. **Tasks (`tasks`)**: Segmented task view (`清单` list | `流程图` React Flow DAG | `白板` offline Excalidraw & room notes) with slide-over `TaskDrawer`.
3. **Code (`code`)**: Safe isolated Git worktrees, speculative merge queue (`require_verified: true`), and `@antv/g6` v5 module dependency map with Blast Radius inspection.
4. **Studio (`studio`)**: Cost & Token Flow (`echarts`), MCP Tool Footprint (`<=30` tools threshold), Skills & Rules Parity (`markmap-view`), and Project-Scoped Governed Memory & System Doctor.

## Quality & Security Rules

- Strict CSP (`script-src 'self'`, `base-uri 'none'`, `frame-ancestors 'none'`) with zero external font or script CDN calls.
- Zero middle-dot separators anywhere in UI, copy, diagrams, or documentation.
- Keep `rounded-full` counts under 6 and inline `style` attributes under 14 per source file for clean typography-first hierarchy (`ui_anti_slop = 100`).
- Respect `prefers-reduced-motion` across all SVG dash flow, pulse, and shimmer animations.
