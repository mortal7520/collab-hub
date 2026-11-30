---
name: "CollabHub Design System"
preset: "linear-monochrome-obsidian"
colors:
  background: "#09090B"
  surface: "#111114"
  surface-elevated: "#16161A"
  primary: "#F7F8F8"
  on-primary: "#09090B"
  secondary: "#8A8F98"
  tertiary: "#62666D"
  accent: "#5E6AD2"
  status-working: "#F59E0B"
  status-ok: "#22C55E"
  status-urgent: "#EF4444"
  status-offline: "#52525B"
  border: "rgba(255, 255, 255, 0.08)"
  light-background: "#FFFFFF"
  light-surface: "#FAFAFA"
  light-primary: "#111113"
typography:
  display: "Inter"
  body: "Inter"
  mono: "JetBrains Mono"
rounded:
  sm: "4px"
  md: "6px"
  lg: "10px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "36px"
---

# DESIGN.md - CollabHub (Linear / Raycast Monochrome Glance System)

## Overview

Neutral carbon-obsidian instrument cockpit (`#09090B -> #111114 -> #16161A`) with pure-white monochrome primary actions (`#F7F8F8` text `#09090B`), hairline borders (`rgba(255, 255, 255, 0.08)`), and a light alabaster twin (`#FFFFFF / #FAFAFA`). Semantic hues are reserved strictly for live state dots, status bars, and urgent alerts so agents and approvals stand out in under one second.

## Visual Hierarchy & Glanceability

- Lead the default viewport with spatial diagrams and scannable status rows (Attention Queue + Animated Circuit Flow + Agent Herd Rows + Multi-Agent Swimlanes) instead of verbose paragraphs or duplicated navigation strips.
- Express hierarchy through brightness steps (`#F7F8F8` primary -> `#8A8F98` secondary -> `#62666D` muted), hairline dividers, and `font-variant-numeric: tabular-nums` rather than card-in-card nesting or rainbow badge borders.
- Keep headers clean: one unmistakable primary action (`+ Dispatch`), quiet connection status, search, language, and theme switch.

## Motion & Micro-Interactions

- Follow Emil Kowalski / Rauno Freiberg discipline: GPU-composited `transform`, `opacity`, and SVG `stroke-dashoffset` under `200ms` using `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`.
- Never flash transitions across elements when switching dark/light themes (`.theme-switching * { transition: none !important; }`).
- Pause SVG animations when the tab is hidden (`document.hidden`) and satisfy `@media (prefers-reduced-motion: reduce)`.

## Accessibility Floor

- Include `<meta name="viewport" content="width=device-width, initial-scale=1.0" />`, responsive breakpoints, visible `:focus-visible` focus rings (`#5E6AD2`), and keyboard navigation (`Alt+J` / `Ctrl+K`).
- Maintain WCAG AA contrast (`>= 4.5:1` body copy, `>= 3:1` UI graphics).

## Anti-Slop Bans (DO NOT)

- DO NOT stack rainbow outlined `.pill` badges in headers, toolbars, or card metadata.
- DO NOT use purple ambient corner glows, blurry drop-shadow cards, or decorative purple-to-cyan gradients.
- DO NOT use middle-dot (`\u00b7`) separators anywhere in UI chrome, labels, or diagrams; use clean horizontal gaps, `/` or `|`.
- DO NOT block the first screen with marketing copy cards when real live agent state belongs there.
