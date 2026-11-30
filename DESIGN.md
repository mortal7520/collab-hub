---
name: "CollabHub v4.0 Design System"
preset: "warm-ivory-editorial"
colors:
  background: "#FAF9F5"
  surface: "#FFFFFF"
  surface-subtle: "#F3F0E8"
  surface-elevated: "#FFFFFF"
  ink: "#141413"
  secondary: "#4D4B46"
  muted: "#6E6B64"
  accent: "#CC785C"
  accent-active: "#B35F44"
  on-accent: "#FFFFFF"
  status-ok: "#2E7D5B"
  status-warn: "#B8731E"
  status-err: "#C0453E"
  status-info: "#3B6E8C"
  border: "#E6E1D7"
  border-strong: "#D5CEC0"
  dark-background: "#161513"
  dark-surface: "#1F1D1A"
  dark-surface-subtle: "#282521"
  dark-ink: "#F4F1EA"
  dark-muted: "#9A9488"
  dark-accent: "#D98566"
  dark-border: "#2E2A24"
typography:
  display: "-apple-system, BlinkMacSystemFont, Inter, PingFang SC, Microsoft YaHei UI, sans-serif"
  body: "-apple-system, BlinkMacSystemFont, Inter, PingFang SC, Microsoft YaHei UI, sans-serif"
  mono: "JetBrains Mono, Cascadia Mono, ui-monospace, monospace"
rounded:
  sm: "6px"
  md: "10px"
  lg: "14px"
  xl: "18px"
spacing:
  xs: "6px"
  sm: "12px"
  md: "20px"
  lg: "32px"
  xl: "48px"
---

# DESIGN.md - CollabHub v4.0 (Warm Ivory Editorial Workbench)

## Visual Direction

CollabHub v4.0 uses a calm Warm Ivory Editorial surface (`#FAF9F5` canvas, `#FFFFFF` crisp paper cards, `#F3F0E8` warm stone bands, `#141413` charcoal ink, and `#CC785C` terracotta accent) paired with a balanced Warm Espresso dark twin (`#161513` / `#1F1D1A` / `#F4F1EA` / `#D98566`). Every screen targets 40% or more breathing whitespace, single-layer paper elevation instead of box-in-box borders, readable 13px to 15px UI copy, and plain human labels over raw internal error codes.

## Simplified 4-Workspace Information Architecture

1. **Today (`today`)**: Answers two immediate questions — what genuinely blocks on user sign-off right now (`等你拍板`) and what each connected assistant is doing (`团队正在做什么`), plus a quiet 3-item footer summary.
2. **Tasks (`tasks`)**: Segmented task view (`清单` list | `流程图` React Flow DAG | `白板` offline Excalidraw & room notes) with slide-over `TaskDrawer` for live logs, mid-flight steering, handoff verification, causal trace replay, and test-tampering checks.
3. **Code (`code`)**: Safe isolated Git worktrees, speculative merge queue with strict test verification (`require_verified: true`), and a crisp `@antv/g6` v5 card-style dependency map paired with Blast Radius impact inspection.
4. **Studio (`studio`)**: Clean sub-tabs for Cost & Token Flow (Apache `echarts` with balanced token units and zero fabricated numbers), MCP Tool Footprint (`<=30` tools threshold), Skills & Rules Parity (`markmap-view` with escaped HTML safety), and Project-Scoped Governed Memory & System Doctor.

## Quality & Security Rules

- Strict CSP (`script-src 'self'`, `base-uri 'none'`, `frame-ancestors 'none'`) with zero external font or script CDN calls.
- Zero middle-dot (`\u00b7`) separators anywhere in UI, copy, diagrams, or documentation.
- Theme switches wrap DOM updates in `.theme-switching` across two animation frames; destructive merges and running task cancellations require explicit confirmation via `ConfirmModal`.
