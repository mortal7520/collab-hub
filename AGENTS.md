# CollabHub Repository Agent Instructions (`v8.0.0`)

## Modular & Detachable Architecture Rules
1. **Single Registry (`modules.json`)**: Register all feature packs (`src/packs/<id>/index.mjs`) and capability slots in `modules.json`. Never hardcode scattered pack lists or mutate `modules.json` with runtime probe timestamps.
2. **Strict Pack Isolation (`<= 400 LOC`)**: Keep every file in `src/kernel/` and `src/packs/` at or below `400` lines. Packs may import from `../../kernel/*` or Node.js built-ins (`node:*`), never directly from sibling `../<other-pack>/*` directories.
3. **Zero-Break Detach**: Cross-pack calls must use `callCapability` / `callCapabilitySync` with safe fallbacks so disabling any pack via `collab-hub module disable <id>` or `COLLAB_HUB_DISABLE_MODULES` produces zero runtime, build, or doctor errors.
4. **License & Copy Hygiene**: Maintain `0` runtime npm dependencies in root `package.json`, `0` GPL/AGPL/SSPL/BUSL/EPL code, `0` silent `catch {}` blocks in modular packs, and `0` `U+00B7`/`U+30FB` middle-dot characters.
5. **Verification Gate**: Run `node bin/collab-hub.mjs module verify`, `node bin/collab-hub.mjs quality --strict --dir .`, and `npm test` before merging.
