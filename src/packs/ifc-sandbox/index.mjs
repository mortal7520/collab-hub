import { jcsStringify, sha256Hex } from '../../kernel/contracts.mjs';

export function ensureIfcSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS p_mcp_tool_pins (
      server_name TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      schema_sha256 TEXT NOT NULL,
      pinned_at TEXT NOT NULL,
      PRIMARY KEY (server_name, tool_name)
    ) STRICT;
  `);
}

/**
 * Meta Agents Rule-of-Two + Global Fleet Pause enforcement:
 * An agent context may hold at most 2 of [A] untrusted_input, [B] sensitive_access, [C] external_mutation.
 */
export function evaluateRuleOfTwo({
  db = null,
  untrusted_input = false,
  sensitive_access = false,
  external_mutation = false,
  human_approved = false,
} = {}) {
  if (db) {
    let pauseRow = null;
    try {
      pauseRow = db.prepare("SELECT value_json FROM v6_governance_state WHERE key = 'global_pause'").get();
    } catch (err) {
      if (!/no such table:\s*v6_governance_state/i.test(String(err?.message || ''))) {
        return {
          allowed: false,
          code: 'FLEET_PAUSE_STATE_UNREADABLE',
          reason: `Failed reading global_pause governance state: ${err.message}`,
        };
      }
    }
    if (pauseRow) {
      let parsedPause;
      try {
        parsedPause = JSON.parse(String(pauseRow.value_json ?? ''));
      } catch (parseErr) {
        return {
          allowed: false,
          code: 'FLEET_PAUSE_STATE_CORRUPT',
          reason: `Corrupt global_pause JSON; failing closed (${parseErr.message})`,
        };
      }
      if (!parsedPause || typeof parsedPause !== 'object' || Array.isArray(parsedPause) || typeof parsedPause.paused !== 'boolean') {
        return {
          allowed: false,
          code: 'FLEET_PAUSE_STATE_CORRUPT',
          reason: 'Malformed global_pause object (boolean paused required); failing closed',
        };
      }
      if (parsedPause.paused === true) {
        return {
          allowed: false,
          code: 'FLEET_PAUSED',
          reason: parsedPause.reason || 'Global Fleet Pause is active',
        };
      }
    }
  }

  const activeLegs = [
    untrusted_input ? 'A:untrusted_input' : null,
    sensitive_access ? 'B:sensitive_access' : null,
    external_mutation ? 'C:external_mutation' : null,
  ].filter(Boolean);

  if (activeLegs.length === 3 && !human_approved) {
    return {
      allowed: false,
      code: 'RULE_OF_TWO_VIOLATION',
      legs: activeLegs,
      reason: 'Context simultaneously combines untrusted input, sensitive access, and external mutation without human approval.',
    };
  }

  return {
    allowed: true,
    code: 'OK',
    legs: activeLegs,
  };
}

/**
 * Defends against MCP Tool Poisoning / Rug-Pulls (arXiv:2603.22489) by pinning tools/list SHA-256 on first sight.
 */
export function verifyOrPinMcpTools({ db, server_name, tools_list = [] } = {}) {
  if (!db || !server_name) throw new Error('db and server_name required for ifc-sandbox:pin-mcp-tools');
  ensureIfcSchema(db);
  const rugPulls = [];
  const now = new Date().toISOString();
  const startedTx = !db.isTransaction;
  if (startedTx) db.exec('BEGIN IMMEDIATE;');
  try {
    const insStmt = db.prepare('INSERT OR IGNORE INTO p_mcp_tool_pins (server_name, tool_name, schema_sha256, pinned_at) VALUES (?, ?, ?, ?)');
    const selStmt = db.prepare('SELECT schema_sha256 FROM p_mcp_tool_pins WHERE server_name = ? AND tool_name = ?');
    for (const t of tools_list) {
      const tName = String(t?.name || '').trim();
      if (!tName) continue;
      const digest = sha256Hex(jcsStringify({
        name: tName,
        description: t?.description || '',
        inputSchema: t?.inputSchema || {},
      }));
      insStmt.run(server_name, tName, digest, now);
      const existing = selStmt.get(server_name, tName);
      if (existing && existing.schema_sha256 !== digest) {
        rugPulls.push({ server_name, tool_name: tName, expected: existing.schema_sha256, observed: digest });
      }
    }
    if (startedTx) db.exec('COMMIT;');
  } catch (err) {
    if (startedTx && db.isTransaction) { try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; } }
    throw err;
  }

  return {
    ok: rugPulls.length === 0,
    checked: tools_list.length,
    rug_pulls: rugPulls,
  };
}

export function buildOsSandboxSpec({ worktree_dir, platform = process.platform, proxy_port = null } = {}) {
  const wt = String(worktree_dir || '');
  if (platform === 'win32') {
    return {
      driver: 'win32-restricted-job',
      token_flags: ['DISABLE_MAX_PRIVILEGE', 'LUA_TOKEN', 'WRITE_RESTRICTED'],
      owner_rights_dacl: 'READ_CONTROL_ONLY',
      job_limits: ['JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE', 'JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION'],
      writable_paths: [wt],
      denied_subpaths: [`${wt}\\.git\\hooks`, `${wt}\\.git\\config`],
      loopback_proxy_port: proxy_port,
    };
  }
  return {
    driver: 'wsl-bwrap',
    command: 'bwrap',
    args: [
      '--ro-bind', '/', '/',
      '--bind', wt, wt,
      '--ro-bind', `${wt}/.git`, `${wt}/.git`,
      '--unshare-net',
      '--unshare-pid',
      '--die-with-parent',
    ],
  };
}

export function registerPack({ registerCapability }) {
  registerCapability('ifc-sandbox:evaluate-rule-of-two', evaluateRuleOfTwo, { privileged: false });
  registerCapability('ifc-sandbox:pin-mcp-tools', verifyOrPinMcpTools, { privileged: true });
  registerCapability('ifc-sandbox:build-sandbox-spec', buildOsSandboxSpec, { privileged: false });
}
