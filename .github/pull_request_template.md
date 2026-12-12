## Summary
- Briefly describe what changed and why.

## Verification
- [ ] `node scripts/check-budget.mjs` passes (downward-only layers, `0` runtime deps, 450 LOC/file soft advisory)
- [ ] `fallow dead-code --fail-on-issues --quiet` and `fallow dupes --fail-on-issues --quiet` pass (`0` dead code, `0` clone groups)
- [ ] `node --test test/*.test.mjs` passes
- [ ] Added negative regression tests for any security, gate, or state-machine change
- [ ] No new copyleft licenses in `tools.json` and no consumer OAuth proxying
