import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fsyncParentDirBestEffort, jcsStringify, sha256Hex, truncateUtf16Safe } from '../../kernel/contracts.mjs';

let EPHEMERAL_SIGNING_KEYS = null;

function parseStoredKeyFile(keyFile) {
  const stored = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
  if (!stored?.pubDerHex || !stored?.privDerHex) {
    throw new Error('AUDIT_SIGNING_KEY_CORRUPT: missing pubDerHex or privDerHex');
  }
  const publicKey = createPublicKey({ key: Buffer.from(stored.pubDerHex, 'hex'), format: 'der', type: 'spki' });
  const privateKey = createPrivateKey({ key: Buffer.from(stored.privDerHex, 'hex'), format: 'der', type: 'pkcs8' });
  if (publicKey.asymmetricKeyType !== 'ed25519' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('AUDIT_SIGNING_KEY_CORRUPT: key pair must use Ed25519');
  }
  const derivedPubHex = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('hex');
  if (derivedPubHex !== stored.pubDerHex) {
    throw new Error('AUDIT_SIGNING_KEY_MISMATCH: stored public key does not match private key');
  }
  return { publicKey, privateKey, pubDerHex: stored.pubDerHex, keyFingerprint: sha256Hex(stored.pubDerHex).slice(0, 24) };
}

function readSigningKeysReadOnly(keyFile = null) {
  if (keyFile) {
    if (!fs.existsSync(keyFile)) return { ok: false, reason: 'trusted_signing_key_missing' };
    try { return { ok: true, keys: parseStoredKeyFile(keyFile) }; }
    catch (err) { return { ok: false, reason: `trusted_signing_key_unreadable:${err.message}` }; }
  }
  if (EPHEMERAL_SIGNING_KEYS) return { ok: true, keys: EPHEMERAL_SIGNING_KEYS };
  return { ok: false, reason: 'trusted_signing_key_unavailable' };
}

function loadOrInitSigningKeysForAppend({ allowCreate = true, keyFile = null } = {}) {
  if (keyFile) {
    if (fs.existsSync(keyFile)) return parseStoredKeyFile(keyFile);
    if (!allowCreate) {
      throw new Error('AUDIT_SIGNING_KEY_LOST: audit ledger is already initialized but host signing key file is missing');
    }
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubDerHex = publicKey.export({ type: 'spki', format: 'der' }).toString('hex');
    const privDerHex = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('hex');
    const keyFingerprint = sha256Hex(pubDerHex).slice(0, 24);
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    const tmpKey = `${keyFile}.tmp.${process.pid}.${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const payloadJson = `${JSON.stringify({ pubDerHex, privDerHex, keyFingerprint }, null, 2)}\n`;
    let createdTmp = false;
    try {
      const fd = fs.openSync(tmpKey, 'wx', 0o600);
      createdTmp = true;
      try { fs.writeFileSync(fd, payloadJson, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      try {
        fs.linkSync(tmpKey, keyFile);
        fsyncParentDirBestEffort(keyFile);
      } catch (linkErr) {
        if (linkErr?.code === 'EEXIST') return parseStoredKeyFile(keyFile);
        throw linkErr;
      }
      return { publicKey, privateKey, pubDerHex, keyFingerprint };
    } finally {
      if (createdTmp) { try { if (fs.existsSync(tmpKey)) fs.unlinkSync(tmpKey); } catch (e) { void e; } }
    }
  }
  if (EPHEMERAL_SIGNING_KEYS) return EPHEMERAL_SIGNING_KEYS;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubDerHex = publicKey.export({ type: 'spki', format: 'der' }).toString('hex');
  EPHEMERAL_SIGNING_KEYS = { publicKey, privateKey, pubDerHex, keyFingerprint: sha256Hex(pubDerHex).slice(0, 24) };
  return EPHEMERAL_SIGNING_KEYS;
}

function checkImmutabilityTriggers(db) {
  const rows = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'p_audit_ledger'").all();
  const map = new Map(rows.map((t) => [t.name, String(t.sql || '')]));
  const check = (sql, verb, trigName) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    const re = new RegExp(
      `^CREATE TRIGGER (?:IF NOT EXISTS )?["'\`[]?${trigName}["'\`\\]]? BEFORE ${verb} ON ["'\`[]?p_audit_ledger["'\`\\]]? (?:FOR EACH ROW )?BEGIN SELECT RAISE\\(\\s*ABORT\\s*,\\s*'AUDIT_LEDGER_IMMUTABLE[^']*'\\s*\\)\\s*;\\s*END$`,
      'i',
    );
    return re.test(norm);
  };
  return check(map.get('trg_p_audit_no_update') || '', 'UPDATE', 'trg_p_audit_no_update')
    && check(map.get('trg_p_audit_no_delete') || '', 'DELETE', 'trg_p_audit_no_delete');
}

function wasLedgerInitialized(db) {
  const hasMeta = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'hub_meta'").get();
  if (!hasMeta) return false;
  return db.prepare("SELECT value FROM hub_meta WHERE key = 'audit_ledger_initialized'").get()?.value === '1';
}

export function ensureAuditLedgerSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS p_audit_ledger (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      ts_utc TEXT NOT NULL,
      pack_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      actor_key_fp TEXT NOT NULL,
      pub_key_der_hex TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      target_ref TEXT NOT NULL,
      params_sha256 TEXT NOT NULL,
      redacted_json TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL UNIQUE,
      ed25519_sig_hex TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS trg_p_audit_no_update BEFORE UPDATE ON p_audit_ledger
    BEGIN SELECT RAISE(ABORT, 'AUDIT_LEDGER_IMMUTABLE: UPDATE forbidden on p_audit_ledger'); END;
    CREATE TRIGGER IF NOT EXISTS trg_p_audit_no_delete BEFORE DELETE ON p_audit_ledger
    BEGIN SELECT RAISE(ABORT, 'AUDIT_LEDGER_IMMUTABLE: DELETE forbidden on p_audit_ledger'); END;
  `);
  if (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'hub_meta'").get()) {
    db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      'audit_ledger_initialized', '1', new Date().toISOString(),
    );
  }
}

function computeSignedPreimage(row) {
  return jcsStringify({
    seq: Number(row.seq),
    event_id: String(row.event_id),
    ts_utc: String(row.ts_utc),
    pack_id: String(row.pack_id),
    actor: String(row.actor),
    actor_key_fp: String(row.actor_key_fp),
    pub_key_der_hex: String(row.pub_key_der_hex),
    action_kind: String(row.action_kind),
    target_ref: String(row.target_ref),
    params_sha256: String(row.params_sha256),
    redacted_json: String(row.redacted_json),
    prev_hash: String(row.prev_hash),
  });
}

export function appendAuditLedgerEntry({
  db, pack_id = 'kernel', actor = 'system', action_kind = 'tool_call', target_ref = '*', payload = {}, _keyFile = null,
} = {}) {
  if (!db) throw new Error('db handle is required for audit-ledger:append');
  const eventId = `aud_${randomUUID().replaceAll('-', '')}`;
  const tsUtc = new Date().toISOString();
  const canonicalPayload = jcsStringify(payload === undefined ? {} : payload);
  const paramsSha = sha256Hex(canonicalPayload);
  const redactedJson = truncateUtf16Safe(canonicalPayload, 4096);

  const inOuterTx = Boolean(db.isTransaction);
  const spName = `sp_aud_${eventId.slice(4, 16)}`;
  if (inOuterTx) db.exec(`SAVEPOINT ${spName};`);
  else db.exec('BEGIN IMMEDIATE;');

  let nextSeq = 1;
  let prevHash = '0'.repeat(64);
  let entryHash = '';
  let sigHex = '';
  let keys = null;
  try {
    const tblExists = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'p_audit_ledger'").get();
    const priorInit = wasLedgerInitialized(db);
    let hasExistingRows = false;
    if (!tblExists) {
      if (priorInit) {
        throw new Error('AUDIT_LEDGER_TAMPERED: p_audit_ledger was dropped after initialization; refusing to conceal loss');
      }
      ensureAuditLedgerSchema(db);
    } else {
      if (!checkImmutabilityTriggers(db)) {
        throw new Error('AUDIT_LEDGER_TAMPERED: immutability triggers missing or conditional');
      }
      hasExistingRows = Boolean(db.prepare('SELECT 1 FROM p_audit_ledger LIMIT 1').get());
    }
    keys = loadOrInitSigningKeysForAppend({ allowCreate: !(priorInit || hasExistingRows), keyFile: _keyFile });

    const lastRow = db.prepare('SELECT seq, entry_hash, pub_key_der_hex FROM p_audit_ledger ORDER BY seq DESC LIMIT 1').get();
    if (lastRow && String(lastRow.pub_key_der_hex || '') !== keys.pubDerHex) {
      throw new Error('AUDIT_SIGNING_KEY_MISMATCH_WITH_LEDGER: active signing key does not match established ledger identity');
    }
    nextSeq = lastRow ? Number(lastRow.seq) + 1 : 1;
    prevHash = lastRow ? String(lastRow.entry_hash) : '0'.repeat(64);
    entryHash = sha256Hex(computeSignedPreimage({
      seq: nextSeq, event_id: eventId, ts_utc: tsUtc, pack_id, actor,
      actor_key_fp: keys.keyFingerprint, pub_key_der_hex: keys.pubDerHex,
      action_kind, target_ref, params_sha256: paramsSha, redacted_json: redactedJson, prev_hash: prevHash,
    }));
    sigHex = sign(null, Buffer.from(entryHash, 'utf8'), keys.privateKey).toString('hex');

    db.prepare(`
      INSERT INTO p_audit_ledger (
        seq, event_id, ts_utc, pack_id, actor, actor_key_fp, pub_key_der_hex,
        action_kind, target_ref, params_sha256, redacted_json, prev_hash, entry_hash, ed25519_sig_hex
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nextSeq, eventId, tsUtc, String(pack_id), String(actor), keys.keyFingerprint, keys.pubDerHex,
      String(action_kind), String(target_ref), paramsSha, redactedJson, prevHash, entryHash, sigHex,
    );
    if (inOuterTx) db.exec(`RELEASE SAVEPOINT ${spName};`);
    else db.exec('COMMIT;');
  } catch (err) {
    try {
      if (inOuterTx) db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
      else db.exec('ROLLBACK;');
    } catch (rbErr) { void rbErr; }
    throw err;
  }

  return {
    ok: true, committed: !inOuterTx, seq: nextSeq, event_id: eventId, prev_hash: prevHash,
    entry_hash: entryHash, ed25519_sig: sigHex, actor_key_fp: keys.keyFingerprint,
  };
}

export function verifyAuditLedger({ db, trusted_pub_keys = null, _keyFile = null } = {}) {
  if (!db) throw new Error('db handle is required for audit-ledger:verify');
  const tblExists = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'p_audit_ledger'").get();
  if (!tblExists) {
    if (wasLedgerInitialized(db)) {
      return {
        ok: false, verified_count: 0, merkle_root: '0'.repeat(64), triggers_intact: false,
        failures: [{ seq: 0, reason: 'audit_ledger_table_dropped' }],
      };
    }
    return { ok: true, verified_count: 0, merkle_root: '0'.repeat(64), triggers_intact: false, initialized: false, failures: [] };
  }

  const failures = [];
  let trustedKeySet = new Set();
  if (Array.isArray(trusted_pub_keys) && trusted_pub_keys.length > 0) {
    trustedKeySet = new Set(trusted_pub_keys.map((k) => String(k).trim()));
  } else {
    const roKeys = readSigningKeysReadOnly(_keyFile);
    if (roKeys.ok) trustedKeySet = new Set([roKeys.keys.pubDerHex]);
    else failures.push({ seq: 0, reason: roKeys.reason });
  }

  const triggersIntact = checkImmutabilityTriggers(db);
  if (!triggersIntact) failures.push({ seq: 0, reason: 'immutability_trigger_missing' });

  const rows = db.prepare('SELECT * FROM p_audit_ledger ORDER BY seq ASC').all();
  let expectedPrev = '0'.repeat(64);
  for (const r of rows) {
    if (r.prev_hash !== expectedPrev) failures.push({ seq: r.seq, reason: 'broken_prev_hash_link' });
    if (!trustedKeySet.has(String(r.pub_key_der_hex || ''))) failures.push({ seq: r.seq, reason: 'untrusted_signing_key' });
    const derivedFp = sha256Hex(String(r.pub_key_der_hex || '')).slice(0, 24);
    if (r.actor_key_fp !== derivedFp) failures.push({ seq: r.seq, reason: 'actor_key_fp_spoofed' });
    if (String(r.redacted_json || '').length < 4095 && sha256Hex(r.redacted_json) !== r.params_sha256) {
      failures.push({ seq: r.seq, reason: 'redacted_json_tampered' });
    }
    const recomputed = sha256Hex(computeSignedPreimage({ ...r, actor_key_fp: derivedFp }));
    if (recomputed !== r.entry_hash) failures.push({ seq: r.seq, reason: 'entry_hash_tampered' });
    try {
      const pubKey = createPublicKey({ key: Buffer.from(r.pub_key_der_hex, 'hex'), format: 'der', type: 'spki' });
      if (!verify(null, Buffer.from(r.entry_hash, 'utf8'), pubKey, Buffer.from(r.ed25519_sig_hex, 'hex'))) {
        failures.push({ seq: r.seq, reason: 'invalid_ed25519_signature' });
      }
    } catch (err) {
      failures.push({ seq: r.seq, reason: `key_error:${err.message}` });
    }
    expectedPrev = r.entry_hash;
  }

  return {
    ok: failures.length === 0,
    verified_count: rows.length,
    merkle_root: rows.length === 0 ? '0'.repeat(64) : sha256Hex(rows.map((r) => r.entry_hash).join(':')),
    triggers_intact: triggersIntact,
    failures,
  };
}

export function buildAgentTraceRecord({
  revision = 'HEAD', vcs_type = 'git', tool_name = 'collab-hub', tool_version = '7.0.0', files = [],
} = {}) {
  return {
    version: '0.1.0',
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    vcs: { type: vcs_type, revision: String(revision) },
    tool: { name: tool_name, version: tool_version },
    files: files.map((f) => ({
      path: String(f.path || '').replaceAll('\\', '/'),
      conversations: [{
        url: `collabhub://sessions/${encodeURIComponent(String(f.session_id || 'local'))}`,
        contributor: { type: f.contributor_type || 'ai', model_id: String(f.model_id || 'unknown/model') },
        ranges: [{
          start_line: Math.max(1, Number(f.start_line || 1)),
          end_line: Math.max(1, Number(f.end_line || 1)),
          ...(f.content ? { content_hash: `sha256:${sha256Hex(f.content).slice(0, 16)}` } : {}),
        }],
      }],
    })),
  };
}

export function registerPack({ registerCapability, appRoot = null }) {
  const boundKeyFile = appRoot ? path.join(appRoot, 'data', 'status', 'audit-signing-key.json') : null;
  registerCapability('audit-ledger:append', (p = {}) => appendAuditLedgerEntry({ ...p, _keyFile: boundKeyFile }), { privileged: true });
  registerCapability('audit-ledger:verify', (p = {}) => verifyAuditLedger({ ...p, _keyFile: boundKeyFile }), { privileged: false });
  registerCapability('audit-ledger:agent-trace', buildAgentTraceRecord, { privileged: false });
}
