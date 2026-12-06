import * as sqliteMod from 'node:sqlite';

const C = sqliteMod.constants || {};
const SQLITE_CONST = Object.freeze({
  SQLITE_OK: C.SQLITE_OK ?? 0, SQLITE_DENY: C.SQLITE_DENY ?? 1, SQLITE_IGNORE: C.SQLITE_IGNORE ?? 2,
  SQLITE_CREATE_INDEX: C.SQLITE_CREATE_INDEX ?? 1, SQLITE_CREATE_TABLE: C.SQLITE_CREATE_TABLE ?? 2,
  SQLITE_CREATE_TEMP_INDEX: C.SQLITE_CREATE_TEMP_INDEX ?? 3, SQLITE_CREATE_TEMP_TABLE: C.SQLITE_CREATE_TEMP_TABLE ?? 4,
  SQLITE_CREATE_TEMP_TRIGGER: C.SQLITE_CREATE_TEMP_TRIGGER ?? 5, SQLITE_CREATE_TEMP_VIEW: C.SQLITE_CREATE_TEMP_VIEW ?? 6,
  SQLITE_CREATE_TRIGGER: C.SQLITE_CREATE_TRIGGER ?? 7, SQLITE_CREATE_VIEW: C.SQLITE_CREATE_VIEW ?? 8,
  SQLITE_DELETE: C.SQLITE_DELETE ?? 9, SQLITE_DROP_INDEX: C.SQLITE_DROP_INDEX ?? 10, SQLITE_DROP_TABLE: C.SQLITE_DROP_TABLE ?? 11,
  SQLITE_DROP_TEMP_INDEX: C.SQLITE_DROP_TEMP_INDEX ?? 12, SQLITE_DROP_TEMP_TABLE: C.SQLITE_DROP_TEMP_TABLE ?? 13,
  SQLITE_DROP_TEMP_TRIGGER: C.SQLITE_DROP_TEMP_TRIGGER ?? 14, SQLITE_DROP_TEMP_VIEW: C.SQLITE_DROP_TEMP_VIEW ?? 15,
  SQLITE_DROP_TRIGGER: C.SQLITE_DROP_TRIGGER ?? 16, SQLITE_DROP_VIEW: C.SQLITE_DROP_VIEW ?? 17,
  SQLITE_INSERT: C.SQLITE_INSERT ?? 18, SQLITE_PRAGMA: C.SQLITE_PRAGMA ?? 19, SQLITE_READ: C.SQLITE_READ ?? 20,
  SQLITE_SELECT: C.SQLITE_SELECT ?? 21, SQLITE_TRANSACTION: C.SQLITE_TRANSACTION ?? 22, SQLITE_UPDATE: C.SQLITE_UPDATE ?? 23,
  SQLITE_ATTACH: C.SQLITE_ATTACH ?? 24, SQLITE_DETACH: C.SQLITE_DETACH ?? 25, SQLITE_ALTER_TABLE: C.SQLITE_ALTER_TABLE ?? 26,
  SQLITE_REINDEX: C.SQLITE_REINDEX ?? 27, SQLITE_ANALYZE: C.SQLITE_ANALYZE ?? 28,
  SQLITE_FUNCTION: C.SQLITE_FUNCTION ?? 31, SQLITE_SAVEPOINT: C.SQLITE_SAVEPOINT ?? 32, SQLITE_RECURSIVE: C.SQLITE_RECURSIVE ?? 33,
});

const INTERNAL_SQLITE_TABLES = new Set([
  'sqlite_schema', 'sqlite_master', 'sqlite_temp_schema', 'sqlite_temp_master', 'sqlite_sequence', 'sqlite_stat1', 'sqlite_stat4',
]);

const AUTHORIZER_STACK = new WeakMap();

function installComposedAuthorizer(db, stack) {
  if (!stack || stack.length === 0) {
    db.setAuthorizer(null);
    return;
  }
  db.setAuthorizer((actionCode, arg1, arg2, arg3, arg4) => {
    let ignored = false;
    for (const guard of stack) {
      const verdict = guard(actionCode, arg1, arg2, arg3, arg4);
      if (verdict === SQLITE_CONST.SQLITE_DENY) return SQLITE_CONST.SQLITE_DENY;
      if (verdict === SQLITE_CONST.SQLITE_IGNORE) ignored = true;
    }
    return ignored ? SQLITE_CONST.SQLITE_IGNORE : SQLITE_CONST.SQLITE_OK;
  });
}

function pushAuthorizer(db, fn) {
  let stack = AUTHORIZER_STACK.get(db);
  if (!stack) {
    stack = [];
    AUTHORIZER_STACK.set(db, stack);
  }
  stack.push(fn);
  installComposedAuthorizer(db, stack);
  return fn;
}

function popAuthorizer(db, expectedFn = null) {
  const stack = AUTHORIZER_STACK.get(db);
  if (!stack || stack.length === 0) return;
  if (expectedFn && stack[stack.length - 1] !== expectedFn) {
    return;
  }
  stack.pop();
  try {
    installComposedAuthorizer(db, stack);
  } catch (err) {
    void err;
  }
}

function isSystemTable(tbl) {
  const s = String(tbl || '').trim();
  return !s || INTERNAL_SQLITE_TABLES.has(s.toLowerCase());
}

function stripLeadingSqlTrivia(sql) {
  let s = String(sql || '');
  for (;;) {
    const next = s.replace(/^(?:\s+|--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)+/, '');
    if (next === s) return next;
    s = next;
  }
}

/**
 * Compile-time SQL analyzer powered by native node:sqlite setAuthorizer + EXPLAIN QUERY PLAN.
 */
export function analyzeSqlQueries(db, queries = [], {
  smallLookupTables = [],
  enforcePackGrants = null,
} = {}) {
  const smallSet = new Set(smallLookupTables.map((t) => String(t).toLowerCase()));
  const supportsAuthorizer = typeof db?.setAuthorizer === 'function';
  const lineage = {};
  const errors = [];
  const eqpWarnings = [];

  if (!supportsAuthorizer) {
    errors.push({
      id: 'authorizer_capability',
      pack_id: null,
      error: 'SQLITE_AUTHORIZER_UNAVAILABLE: Node >=24.10.0 native db.setAuthorizer is required for governed SQL analysis',
    });
    return {
      ok: false,
      authorizer_supported: false,
      checked_count: 0,
      errors,
      eqp_warnings: eqpWarnings,
      lineage,
    };
  }

  for (const item of queries) {
    const id = String(item?.id || 'anon_sql');
    const sql = String(item?.sql || '').trim();
    const allowFullScan = Boolean(item?.allowFullScan);
    const reads = new Set();
    const writes = new Set();
    const ddlOps = new Set();

    let activeAuthToken = null;
    try {
      activeAuthToken = pushAuthorizer(db, (actionCode, arg1, arg2) => {
        if (
          actionCode === SQLITE_CONST.SQLITE_ATTACH
          || actionCode === SQLITE_CONST.SQLITE_DETACH
          || actionCode === SQLITE_CONST.SQLITE_PRAGMA
        ) {
          return SQLITE_CONST.SQLITE_DENY;
        }
        if (actionCode === SQLITE_CONST.SQLITE_READ && !isSystemTable(arg1)) {
          reads.add(String(arg1));
        } else if (
          (actionCode === SQLITE_CONST.SQLITE_INSERT
            || actionCode === SQLITE_CONST.SQLITE_UPDATE
            || actionCode === SQLITE_CONST.SQLITE_DELETE)
          && !isSystemTable(arg1)
        ) {
          writes.add(String(arg1));
        } else if (actionCode >= 1 && actionCode <= 17) {
          const target = String(arg2 || arg1 || '');
          if (target && !isSystemTable(target)) {
            writes.add(target);
            ddlOps.add(`${actionCode}:${target}`);
          }
        }
        return SQLITE_CONST.SQLITE_OK;
      });

      db.prepare(sql);
      if (activeAuthToken) {
        popAuthorizer(db, activeAuthToken);
        activeAuthToken = null;
      }

      const strippedSql = stripLeadingSqlTrivia(sql);
      if (/^(?:SELECT|WITH)\b/i.test(strippedSql)) {
        const planRows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
        for (const pr of planRows) {
          const detail = String(pr.detail || '');
          const isIndexedScan = /\bUSING\s+(?:COVERING\s+)?INDEX\b/i.test(detail);
          const scanMatch = !isIndexedScan && /^SCAN\s+(?:TABLE\s+)?(?:"([^"]+)"|([A-Za-z0-9_]+))(?!\s+VIRTUAL\s+TABLE)/i.exec(detail);
          const scanTable = scanMatch ? (scanMatch[1] || scanMatch[2]) : null;
          if (scanTable && !allowFullScan && !smallSet.has(scanTable.toLowerCase())) {
            eqpWarnings.push({ id, issue: 'full_table_scan', table: scanTable, detail });
          }
          if (/USE TEMP B-TREE FOR (?:ORDER|GROUP) BY/i.test(detail) && !allowFullScan) {
            eqpWarnings.push({ id, issue: 'temp_btree_sort', detail });
          }
        }
      }

      if (enforcePackGrants && item?.pack_id && enforcePackGrants[item.pack_id]) {
        const grant = enforcePackGrants[item.pack_id];
        const owned = new Set((grant.owned_tables || []).map((x) => x.toLowerCase()));
        const readable = new Set([...owned, ...(grant.read_grants || []).map((x) => x.toLowerCase())]);
        for (const w of writes) {
          if (!owned.has(w.toLowerCase())) {
            errors.push({ id, pack_id: item.pack_id, error: `Pack "${item.pack_id}" writes unowned table "${w}"` });
          }
        }
        if (!readable.has('*')) {
          for (const r of reads) {
            if (!readable.has(r.toLowerCase())) {
              errors.push({ id, pack_id: item.pack_id, error: `Pack "${item.pack_id}" reads ungranted table "${r}"` });
            }
          }
        }
      }
    } catch (err) {
      if (supportsAuthorizer && activeAuthToken) {
        popAuthorizer(db, activeAuthToken);
        activeAuthToken = null;
      }
      errors.push({ id, pack_id: item?.pack_id || null, error: err.message });
    }

    lineage[id] = {
      reads: [...reads].sort(),
      writes: [...writes].sort(),
      ddl: [...ddlOps].sort(),
    };
  }

  return {
    ok: errors.length === 0,
    authorizer_supported: supportsAuthorizer,
    checked_count: queries.length,
    errors,
    eqp_warnings: eqpWarnings,
    lineage,
  };
}

/**
 * Executes a synchronous callback under live default-DENY SQLite table-ownership enforcement.
 * Blocks ATTACH, DETACH, PRAGMA, DROP, ALTER, and unowned CREATE/INSERT/UPDATE/DELETE.
 */
export function withPackTableGuard(db, {
  packId,
  ownedTables = [],
  writeGrants = [],
  readGrants = [],
  allowOwnedBootstrapDdl = false,
} = {}, fn) {
  if (!db || typeof db.setAuthorizer !== 'function') {
    throw new Error(`SQLITE_AUTHORIZER_UNAVAILABLE: Node >=24.10.0 native db.setAuthorizer is required for pack "${packId || 'unknown'}"`);
  }
  const owned = new Set(ownedTables.map((t) => String(t).toLowerCase()));
  const writable = new Set([...owned, ...writeGrants.map((t) => String(t).toLowerCase())]);
  const readable = new Set([...writable, ...readGrants.map((t) => String(t).toLowerCase())]);
  const createdOwnedIndexes = new Set();

  const guardToken = pushAuthorizer(db, (actionCode, arg1, arg2) => {
    // 1. Safe query execution plumbing
    if (
      actionCode === SQLITE_CONST.SQLITE_SELECT
      || actionCode === SQLITE_CONST.SQLITE_FUNCTION
      || actionCode === SQLITE_CONST.SQLITE_TRANSACTION
      || actionCode === SQLITE_CONST.SQLITE_SAVEPOINT
      || actionCode === SQLITE_CONST.SQLITE_RECURSIVE
    ) {
      return SQLITE_CONST.SQLITE_OK;
    }

    const tbl1 = String(arg1 || '').trim().toLowerCase();
    const tbl2 = String(arg2 || '').trim().toLowerCase();

    // 2. Table / column reads
    if (actionCode === SQLITE_CONST.SQLITE_READ) {
      if (isSystemTable(tbl1)) return SQLITE_CONST.SQLITE_OK;
      return (readable.has('*') || readable.has(tbl1)) ? SQLITE_CONST.SQLITE_OK : SQLITE_CONST.SQLITE_DENY;
    }

    // 3. Row DML (INSERT / UPDATE / DELETE)
    if (
      actionCode === SQLITE_CONST.SQLITE_INSERT
      || actionCode === SQLITE_CONST.SQLITE_UPDATE
      || actionCode === SQLITE_CONST.SQLITE_DELETE
    ) {
      if (tbl1 === 'sqlite_sequence' && owned.size > 0) return SQLITE_CONST.SQLITE_OK;
      if (allowOwnedBootstrapDdl && (tbl1 === 'sqlite_master' || tbl1 === 'sqlite_schema') && owned.size > 0) {
        return SQLITE_CONST.SQLITE_OK;
      }
      if (isSystemTable(tbl1)) return SQLITE_CONST.SQLITE_DENY;
      return writable.has(tbl1) ? SQLITE_CONST.SQLITE_OK : SQLITE_CONST.SQLITE_DENY;
    }

    // 4. Optional pack bootstrap DDL strictly for owned tables (never DROP/ALTER/ATTACH/PRAGMA)
    if (allowOwnedBootstrapDdl && owned.size > 0) {
      if (actionCode === SQLITE_CONST.SQLITE_CREATE_TABLE) {
        if (tbl1 === 'sqlite_sequence' || owned.has(tbl1)) return SQLITE_CONST.SQLITE_OK;
        return SQLITE_CONST.SQLITE_DENY;
      }
      if (actionCode === SQLITE_CONST.SQLITE_CREATE_INDEX) {
        if (owned.has(tbl2)) {
          if (tbl1 && !tbl1.startsWith('sqlite_autoindex_')) createdOwnedIndexes.add(tbl1);
          return SQLITE_CONST.SQLITE_OK;
        }
        return SQLITE_CONST.SQLITE_DENY;
      }
      if (actionCode === SQLITE_CONST.SQLITE_CREATE_TRIGGER) {
        return owned.has(tbl2) ? SQLITE_CONST.SQLITE_OK : SQLITE_CONST.SQLITE_DENY;
      }
      if (actionCode === SQLITE_CONST.SQLITE_REINDEX && tbl1 && createdOwnedIndexes.has(tbl1)) {
        createdOwnedIndexes.delete(tbl1);
        return SQLITE_CONST.SQLITE_OK;
      }
    }

    // 5. Default DENY: blocks ATTACH, DETACH, PRAGMA, DROP_*, ALTER_TABLE, CREATE_*, REINDEX, ANALYZE
    void packId;
    return SQLITE_CONST.SQLITE_DENY;
  });

  try {
    return fn();
  } finally {
    popAuthorizer(db, guardToken);
  }
}

/**
 * C-level SQLite authorizer for pack migrations: immune to SQL string/comment regex bypasses.
 * Blocks ATTACH, DETACH, PRAGMA, DML (DELETE/UPDATE/INSERT on user tables), DROP, and destructive ALTER.
 */
export function withMigrationSqlAuthorizer(db, { allowDestructive = false, allowAdditiveAlter = true } = {}, fn) {
  if (!db || typeof db.setAuthorizer !== 'function') {
    throw new Error('SQLITE_AUTHORIZER_UNAVAILABLE: Node >=24.10.0 native db.setAuthorizer is required for pack migrations');
  }
  const createdMigIndexes = new Set();
  const migToken = pushAuthorizer(db, (actionCode, arg1) => {
    const tbl = String(arg1 || '').trim().toLowerCase();
    if (actionCode === SQLITE_CONST.SQLITE_REINDEX && tbl && createdMigIndexes.has(tbl)) {
      createdMigIndexes.delete(tbl);
      return SQLITE_CONST.SQLITE_OK;
    }
    // Always block ATTACH, DETACH, PRAGMA, arbitrary REINDEX, ANALYZE, and nested TRANSACTION/SAVEPOINT control
    if (
      actionCode === SQLITE_CONST.SQLITE_ATTACH
      || actionCode === SQLITE_CONST.SQLITE_DETACH
      || actionCode === SQLITE_CONST.SQLITE_PRAGMA
      || actionCode === SQLITE_CONST.SQLITE_REINDEX
      || actionCode === SQLITE_CONST.SQLITE_ANALYZE
      || actionCode === SQLITE_CONST.SQLITE_TRANSACTION
      || actionCode === SQLITE_CONST.SQLITE_SAVEPOINT
    ) {
      return SQLITE_CONST.SQLITE_DENY;
    }
    if (actionCode === SQLITE_CONST.SQLITE_CREATE_INDEX || actionCode === SQLITE_CONST.SQLITE_CREATE_TEMP_INDEX) {
      if (tbl && !tbl.startsWith('sqlite_autoindex_')) createdMigIndexes.add(tbl);
      return SQLITE_CONST.SQLITE_OK;
    }
    // Safe DDL & schema bookkeeping (transaction control reserved strictly for wrapper)
    if (
      actionCode === SQLITE_CONST.SQLITE_CREATE_TABLE
      || actionCode === SQLITE_CONST.SQLITE_CREATE_VIEW
      || actionCode === SQLITE_CONST.SQLITE_CREATE_TRIGGER
      || actionCode === SQLITE_CONST.SQLITE_CREATE_TEMP_TABLE
      || actionCode === SQLITE_CONST.SQLITE_SELECT
      || actionCode === SQLITE_CONST.SQLITE_READ
      || actionCode === SQLITE_CONST.SQLITE_FUNCTION
      || actionCode === SQLITE_CONST.SQLITE_RECURSIVE
    ) {
      return SQLITE_CONST.SQLITE_OK;
    }
    if (actionCode === SQLITE_CONST.SQLITE_ALTER_TABLE && (allowAdditiveAlter || allowDestructive)) {
      return SQLITE_CONST.SQLITE_OK;
    }
    // Internal sqlite_master / sqlite_sequence updates generated by CREATE / ALTER ADD COLUMN DDL
    if (
      (actionCode === SQLITE_CONST.SQLITE_INSERT || actionCode === SQLITE_CONST.SQLITE_UPDATE)
      && (tbl === 'sqlite_master' || tbl === 'sqlite_schema' || tbl === 'sqlite_temp_master' || tbl === 'sqlite_sequence')
    ) {
      return SQLITE_CONST.SQLITE_OK;
    }
    if (actionCode === SQLITE_CONST.SQLITE_DELETE && allowDestructive) {
      return SQLITE_CONST.SQLITE_OK;
    }
    if (
      allowDestructive
      && (
        actionCode === SQLITE_CONST.SQLITE_DROP_TABLE
        || actionCode === SQLITE_CONST.SQLITE_DROP_INDEX
        || actionCode === SQLITE_CONST.SQLITE_DROP_VIEW
        || actionCode === SQLITE_CONST.SQLITE_DROP_TRIGGER
      )
    ) {
      return SQLITE_CONST.SQLITE_OK;
    }
    return SQLITE_CONST.SQLITE_DENY;
  });
  try {
    return fn();
  } finally {
    popAuthorizer(db, migToken);
  }
}
