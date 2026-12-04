import { randomUUID } from 'node:crypto';

const WEIGHTED_INTENT_SIGNALS = [
  {
    category: 'frontend_ui',
    tokens: [
      ['responsive', 3], ['css', 3], ['tailwind', 3], ['animation', 3], ['layout', 2.5],
      ['component', 2.5], ['theme', 2.5], ['frontend', 3], ['ui', 2.5], ['ux', 2.5], ['design', 2],
    ],
  },
  {
    category: 'security_audit',
    tokens: [
      ['vulnerability', 3.5], ['cve', 3.5], ['xss', 3.5], ['csrf', 3.5], ['ssrf', 3.5],
      ['injection', 3], ['security', 2.5], ['audit', 2], ['permission', 1.8], ['secret', 2], ['auth', 1.5],
    ],
  },
  {
    category: 'debugging',
    tokens: [
      ['stacktrace', 3.5], ['deadlock', 3.5], ['regression', 3], ['crash', 3], ['bug', 2.5],
      ['broken', 2], ['fix', 2], ['error', 1.8], ['timeout', 2],
    ],
  },
  {
    category: 'architecture',
    tokens: [
      ['microkernel', 3.5], ['architecture', 3], ['schema', 2.5], ['migration', 2.5],
      ['protocol', 2.5], ['system design', 3], ['refactor', 2], ['blueprint', 2.5],
    ],
  },
  {
    category: 'copywriting',
    tokens: [
      ['copywriting', 3.5], ['bilingual', 3], ['translate', 3], ['changelog', 2.5],
      ['readme', 2.5], ['article', 2], ['landing page', 2.5], ['polish', 2],
    ],
  },
  {
    category: 'linux_ops',
    tokens: [
      ['systemd', 3.5], ['dockerfile', 3], ['docker', 2.5], ['wsl', 2.5],
      ['ubuntu', 2.5], ['nginx', 2.5], ['bash', 2], ['shell', 2],
    ],
  },
  {
    category: 'testing',
    tokens: [
      ['unit test', 3.5], ['e2e', 3], ['coverage', 2.5], ['mutation', 2.5],
      ['assertion', 2.5], ['benchmark', 2.5], ['regression suite', 3],
    ],
  },
  {
    category: 'research',
    tokens: [
      ['literature', 3], ['arxiv', 3.5], ['survey', 3], ['compare', 2.2],
      ['benchmark', 2], ['research', 2.5], ['investigate', 2.2],
    ],
  },
];

/**
 * Multi-label weighted intent scorer replacing brittle first-match-wins regex order.
 */
export function scoreMultiLabelIntents({ prompt = '' } = {}) {
  const lower = String(prompt || '').toLowerCase();
  const scores = [];

  for (const group of WEIGHTED_INTENT_SIGNALS) {
    let total = 0;
    for (const [kw, weight] of group.tokens) {
      const re = new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      if (re.test(lower)) total += weight;
    }
    if (total > 0) {
      scores.push({ category: group.category, weight: Number(total.toFixed(2)) });
    }
  }

  scores.sort((a, b) => b.weight - a.weight);
  if (scores.length === 0) {
    return { category: 'coding', secondary_categories: [], intent_weights: [{ category: 'coding', weight: 1 }] };
  }
  return {
    category: scores[0].category,
    secondary_categories: scores.slice(1).map((s) => s.category),
    intent_weights: scores,
  };
}

export function ensureBudgetReservationsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS p_budget_reservations (
      reservation_id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      reserved_cents INTEGER NOT NULL,
      settled_cents INTEGER,
      status TEXT NOT NULL DEFAULT 'reserved',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
}

/**
 * Paperclip-inspired pre-admission integer-cent atomic budget reservation.
 */
export function reserveBudgetAtomic({ db, scope_id = 'global', cap_cents = 1000, reserve_cents = 10 } = {}) {
  if (!db) throw new Error('db is required for bandit-finops:reserve-budget');
  const capNum = Number(cap_cents);
  const reqNum = Number(reserve_cents);
  if (!Number.isFinite(capNum) || capNum < 0) {
    throw new Error('cap_cents must be a finite non-negative number');
  }
  if (!Number.isFinite(reqNum) || reqNum < 1) {
    throw new Error('reserve_cents must be a finite positive number');
  }
  ensureBudgetReservationsTable(db);
  const safeCap = Math.trunc(capNum);
  const reqCents = Math.max(1, Math.trunc(reqNum));

  db.exec('BEGIN IMMEDIATE;');
  try {
    const row = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_cents ELSE 0 END), 0) AS active_reserved,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN COALESCE(settled_cents, 0) ELSE 0 END), 0) AS total_settled
      FROM p_budget_reservations
      WHERE scope_id = ?
    `).get(scope_id);

    const committed = Number(row.active_reserved || 0) + Number(row.total_settled || 0);
    if (committed + reqCents > safeCap) {
      db.exec('ROLLBACK;');
      return { ok: false, blocked: true, remaining_cents: Math.max(0, safeCap - committed) };
    }

    const resId = `bres_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    db.prepare('INSERT INTO p_budget_reservations VALUES (?, ?, ?, NULL, ?, ?, ?)').run(
      resId,
      scope_id,
      reqCents,
      'reserved',
      now,
      now,
    );
    db.exec('COMMIT;');
    return {
      ok: true,
      reservation_id: resId,
      reserved_cents: reqCents,
      remaining_cents: safeCap - committed - reqCents,
    };
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw err;
  }
}

export function settleBudgetReservation({ db, reservation_id, actual_cents = 0 } = {}) {
  if (!db || !reservation_id) throw new Error('db and reservation_id required');
  const actualNum = Number(actual_cents);
  if (!Number.isFinite(actualNum) || actualNum < 0) {
    throw new Error('actual_cents must be a finite non-negative number');
  }
  ensureBudgetReservationsTable(db);
  const chg = db.prepare(`
    UPDATE p_budget_reservations
    SET status = 'settled', settled_cents = ?, updated_at = ?
    WHERE reservation_id = ? AND status = 'reserved'
  `).run(Math.trunc(actualNum), new Date().toISOString(), reservation_id);
  return { ok: Number(chg?.changes || 0) === 1, reservation_id };
}

export function registerPack({ registerCapability }) {
  registerCapability('bandit-finops:score-intents', scoreMultiLabelIntents);
  registerCapability('bandit-finops:reserve-budget', reserveBudgetAtomic);
  registerCapability('bandit-finops:settle-budget', settleBudgetReservation);
}
