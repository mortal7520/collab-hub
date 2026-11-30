---
name: "CollabHub Design System"
preset: "precision-obsidian"
colors:
  background: "#0B0F14"
  surface: "#131A22"
  primary: "#E8EDF2"
  secondary: "#94A3B8"
  accent: "#10B981"
  info: "#0EA5E9"
  border: "#223041"
typography:
  display: "Space Grotesk"
  body: "IBM Plex Sans"
  mono: "JetBrains Mono"
rounded:
  sm: "4px"
  md: "8px"
  lg: "12px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "36px"
---

# DESIGN.md - CollabHub (Precision Obsidian)

## Overview

Dense instrument-grade dark cockpit prioritizing crisp legibility, neutral depth layers, and emerald/cyan telemetry signals without neon-purple gradients.

## Visual Hierarchy & Grid

- Define one unmistakable primary action per view; keep secondary navigation and metadata quiet.
- Bind all spacing, radii, and colors strictly to CSS custom properties derived from the frontmatter tokens above.
- Preserve readable measure (55ch to 72ch for prose), tabular numerals (`font-variant-numeric: tabular-nums`) for live metrics, and clear above-the-fold composition.

## Interactive States & Motion

- Every button, link, and control must implement real state transitions (no placeholder `href="#"`, empty handlers, or fake alerts).
- Animate only compositor-friendly properties (`transform`, `opacity`) and honor `@media (prefers-reduced-motion: reduce)`.

## Accessibility Floor

- Provide `<meta name="viewport" content="width=device-width, initial-scale=1.0" />` and responsive `@media` breakpoints.
- Keep visible `:focus-visible` keyboard rings on every focusable element and non-empty descriptive `alt` text on informative `<img>` tags.
- Maintain WCAG AA contrast (`>= 4.5:1` body text, `>= 3:1` UI components and large headings).

## Anti-Slop Bans (DO NOT)

- DO NOT use generic indigo-to-pink purple hero gradients (`#6366f1` -> `#ec4899`) as decorative filler.
- DO NOT place tracked-uppercase pill eyebrows above every single heading or wrap simple lists in triple-nested cards.
- DO NOT ship placeholder filler copy, broken imagery, or unverified UI states without inspecting rendered browser output.
