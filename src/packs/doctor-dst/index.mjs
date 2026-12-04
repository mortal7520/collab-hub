import { DatabaseSync } from 'node:sqlite';
import { jcsStringify, sha256Hex } from '../../kernel/contracts.mjs';
import { analyzeSqlQueries } from '../../kernel/sql-authorizer.mjs';

export function verifySqlAndLiveness({
  db,
  queries = [],
  smallLookupTables = ['hub_meta', 'member_status', 'agents', 'recipes'],
  enforcePackGrants = null,
} = {}) {
  if (!db) throw new Error('db handle is required for doctor-dst:verify-sql');
  return analyzeSqlQueries(db, queries, { smallLookupTables, enforcePackGrants });
}

function createMulberry32(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return function nextRand() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * TigerBeetle VOPR-inspired Deterministic Simulation Testing (DST) for lease & double-entry budget invariants.
 * Supports fault injection (`inject_fault: "double_spend" | "stale_lease" | "ledger_drift"`) to prove sensitivity.
 */
export function runDeterministicSim({
  seed = 42,
  steps = 30,
  budget_cap_cents = 500,
  inject_fault = null,
} = {}) {
  const safeSteps = Math.min(2000, Math.max(1, Math.trunc(Number(steps) || 30)));
  const safeCap = Math.min(10_000_000, Math.max(1, Math.trunc(Number(budget_cap_cents) || 500)));
  const rand = createMulberry32(seed);
  const simDb = new DatabaseSync(':memory:');
  const invariantViolations = [];
  let virtualClockMs = 1_760_000_000_000;

  try {
    simDb.exec(`
      CREATE TABLE sim_leases (
        lease_id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        owner TEXT NOT NULL,
        expires_ms INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE sim_ledger (
        step INTEGER PRIMARY KEY,
        op TEXT NOT NULL,
        actor TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        ts_ms INTEGER NOT NULL
      ) STRICT;
    `);

    const agents = ['codex', 'claude', 'dsh', 'agy', 'muse'];
    const scopes = ['zone_auth', 'zone_db', 'zone_ui'];
    let reservedCents = 0;
    let spentCents = 0;

    for (let step = 1; step <= safeSteps; step += 1) {
      virtualClockMs += Math.floor(rand() * 5000) + 100;
      const actor = agents[Math.floor(rand() * agents.length)];
      const scope = scopes[Math.floor(rand() * scopes.length)];
      const roll = rand();

      const staleInjectStep = Math.min(3, safeSteps);
      if (inject_fault === 'stale_lease' && step === staleInjectStep) {
        simDb.prepare('INSERT INTO sim_leases (scope, owner, expires_ms) VALUES (?, ?, ?)').run(
          'zone_fault_stale',
          actor,
          virtualClockMs - 1000,
        );
      } else {
        simDb.prepare('DELETE FROM sim_leases WHERE expires_ms <= ?').run(virtualClockMs);
      }

      if (roll < 0.45) {
        const existing = simDb.prepare('SELECT owner FROM sim_leases WHERE scope = ? AND expires_ms > ?').get(scope, virtualClockMs);
        if (!existing) {
          simDb.prepare('INSERT INTO sim_leases (scope, owner, expires_ms) VALUES (?, ?, ?)').run(
            scope,
            actor,
            virtualClockMs + 12000,
          );
          simDb.prepare('INSERT INTO sim_ledger VALUES (?, ?, ?, ?, ?)').run(step, 'claim', actor, 0, virtualClockMs);
        } else {
          simDb.prepare('INSERT INTO sim_ledger VALUES (?, ?, ?, ?, ?)').run(step, 'claim_conflict', actor, 0, virtualClockMs);
        }
      } else if (roll < 0.80) {
        const cost = Math.floor(rand() * 80) + 10;
        if (reservedCents + spentCents + cost <= safeCap || (inject_fault === 'double_spend' && step === 1)) {
          const appliedCost = (inject_fault === 'double_spend' && step === 1) ? safeCap + cost : cost;
          reservedCents += appliedCost;
          simDb.prepare('INSERT INTO sim_ledger VALUES (?, ?, ?, ?, ?)').run(step, 'reserve_budget', actor, appliedCost, virtualClockMs);
        } else {
          simDb.prepare('INSERT INTO sim_ledger VALUES (?, ?, ?, ?, ?)').run(step, 'budget_blocked', actor, 0, virtualClockMs);
        }
      } else {
        const settle = Math.min(reservedCents, Math.floor(rand() * 50) + 5);
        reservedCents -= settle;
        spentCents += settle;
        simDb.prepare('INSERT INTO sim_ledger VALUES (?, ?, ?, ?, ?)').run(step, 'settle_budget', actor, settle, virtualClockMs);
      }

      if (inject_fault === 'double_spend' && step === 1 && reservedCents <= safeCap) {
        reservedCents = safeCap + 50;
      }

      const stepStale = Number(
        simDb.prepare('SELECT COUNT(*) AS cnt FROM sim_leases WHERE expires_ms <= ?').get(virtualClockMs)?.cnt || 0,
      );
      if (stepStale > 0) {
        invariantViolations.push({ invariant: 'expired_lease_lingering', step, count: stepStale });
      }
    }

    if (inject_fault === 'ledger_drift') {
      spentCents += 17;
    }

    if (reservedCents + spentCents > safeCap || reservedCents < 0) {
      invariantViolations.push({ invariant: 'budget_cap_conservation', reservedCents, spentCents, budget_cap_cents: safeCap });
    }
    const staleRows = simDb.prepare('SELECT COUNT(*) AS cnt FROM sim_leases WHERE expires_ms <= ?').get(virtualClockMs);
    if (Number(staleRows?.cnt || 0) > 0) {
      invariantViolations.push({ invariant: 'expired_lease_lingering', count: Number(staleRows.cnt) });
    }
    const dupScope = simDb.prepare('SELECT scope, COUNT(*) AS cnt FROM sim_leases GROUP BY scope HAVING cnt > 1').all();
    if (dupScope.length > 0) {
      invariantViolations.push({ invariant: 'lease_mutual_exclusion', dupScope });
    }
    const reservedSum = Number(
      simDb.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM sim_ledger WHERE op = 'reserve_budget'").get()?.s || 0,
    );
    const settledSum = Number(
      simDb.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM sim_ledger WHERE op = 'settle_budget'").get()?.s || 0,
    );
    if (settledSum !== spentCents || (reservedSum - settledSum) !== reservedCents) {
      invariantViolations.push({
        invariant: 'double_entry_ledger_mismatch',
        ledger_reserved: reservedSum,
        ledger_settled: settledSum,
        reserved_cents: reservedCents,
        spent_cents: spentCents,
      });
    }

    const dump = {
      leases: simDb.prepare('SELECT scope, owner, expires_ms FROM sim_leases ORDER BY scope ASC, lease_id ASC').all(),
      ledger: simDb.prepare('SELECT * FROM sim_ledger ORDER BY step ASC').all(),
      reserved_cents: reservedCents,
      spent_cents: spentCents,
    };
    const stateSha256 = sha256Hex(jcsStringify(dump));

    return {
      ok: invariantViolations.length === 0,
      seed,
      steps: safeSteps,
      final_clock_ms: virtualClockMs,
      reserved_cents: reservedCents,
      spent_cents: spentCents,
      invariant_violations: invariantViolations,
      state_sha256: stateSha256,
    };
  } finally {
    simDb.close();
  }
}

export function registerPack({ registerCapability }) {
  registerCapability('doctor-dst:verify-sql', verifySqlAndLiveness, { privileged: false });
  registerCapability('doctor-dst:run-sim', runDeterministicSim, { privileged: false });
}
