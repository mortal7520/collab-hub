# CollabHub

Run `npm run verify` before shipping (`module verify` + full test suite + `test/repo-invariants.test.mjs`).
Never hand-edit live `hub.db` WAL/SHM files; use `recover.mjs` after writers stop.
