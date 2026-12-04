---
project: collab-hub
version: 8.0.0
manifest: modules.json
verify_cmd: node bin/collab-hub.mjs module verify
test_cmd: npm test
quality_cmd: node bin/collab-hub.mjs quality --strict --dir .
max_pack_file_loc: 400
forbid_licenses: GPL,AGPL,LGPL,SSPL,BUSL,EPL
---

# CollabHub Repo Workflow Contract (`WORKFLOW.md`)

 Every change to CollabHub must preserve the **Micro-Kernel + 16 Detachable Capability Packs** architecture declared in `modules.json` with strict Spec-vs-Status separation.

## Mandatory Verification Checklist
- [x] `modules.json` remains pure declarative spec (never mutated by runtime probes or timestamps)
- [x] Every file in `src/kernel/` and `src/packs/` stays `<= 400` lines with zero cross-pack internal imports
- [x] `analyzeArchitectureHealth` reports `circular_count === 0`
- [x] `node bin/collab-hub.mjs module verify` exits `0` (SQL `setAuthorizer`, bundle SHA-256, zero middle-dots, seeded DST)
- [x] `npm test` passes 100% across Windows and WSL Ubuntu-24.04
- [x] Cross-family Goldfish review recorded in `ADVERSARIAL-REVIEW.md`
