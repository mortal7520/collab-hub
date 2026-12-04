import { sha256Hex, truncateUtf16Safe } from '../../kernel/contracts.mjs';

export const MICRO_PROFILE_TOOLS = Object.freeze([
  'collab_cockpit',
  'collab_plan',
  'collab_dispatch',
  'collab_poll_batch',
  'collab_mcp_find_tools',
  'collab_mcp_call_tool',
]);

export function ensureVaultSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS p_vault_blobs (
      blob_sha256 TEXT PRIMARY KEY,
      byte_len INTEGER NOT NULL,
      preview_head TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
  `);
}

/**
 * Assembles agent prompts in strict KV-Cache-Safe order:
 * [Static Role Charter] -> [Pinned Graph Snapshot] -> [Static Upstream] -> [Task Prompt] -> [Dynamic Tail Guardrails]
 * Volatile hit-sorted lessons live exclusively in the tail so byte 0..N of the prefix stays 100% cache-aligned.
 */
export function assembleCacheSafePrompt({
  static_blocks = [],
  task_prompt = '',
  dynamic_tail_blocks = [],
} = {}) {
  const cleanStatic = static_blocks.map((b) => String(b || '').trim()).filter(Boolean);
  const cleanPrompt = String(task_prompt || '').trim();
  const cleanTail = dynamic_tail_blocks.map((b) => String(b || '').trim()).filter(Boolean);

  const staticPrefix = [...cleanStatic, cleanPrompt].filter(Boolean).join('\n\n');
  const prefixSha256 = sha256Hex(staticPrefix);
  const assembled = [...cleanStatic, cleanPrompt, ...cleanTail].filter(Boolean).join('\n\n');

  return {
    assembled_prompt: assembled,
    prefix_sha256: prefixSha256,
    static_char_len: staticPrefix.length,
    tail_char_len: cleanTail.join('\n\n').length,
  };
}

/**
 * Lossless content-addressed offloading (Manus pattern): never mutates middle turns with dynamic char counts.
 */
export function offloadLargeOutputToVault({ db = null, raw_output = '', threshold_chars = 4096 } = {}) {
  const text = String(raw_output ?? '');
  if (text.length <= threshold_chars) {
    return { offloaded: false, text, vault_uri: null };
  }
  if (!db) {
    return { offloaded: false, text, vault_uri: null, reason: 'no_db' };
  }
  const digest = sha256Hex(text);
  const vaultUri = `vault://sha256/${digest}`;
  const preview = truncateUtf16Safe(text, 600);

  ensureVaultSchema(db);
  db.prepare(`
    INSERT OR IGNORE INTO p_vault_blobs (blob_sha256, byte_len, preview_head, content, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(digest, Buffer.byteLength(text, 'utf8'), preview, text, new Date().toISOString());

  const stub = [
    `[VAULT_OFFLOAD ref="${vaultUri}" bytes=${Buffer.byteLength(text, 'utf8')}]`,
    preview,
    '[/VAULT_OFFLOAD]',
  ].join('\n');

  return {
    offloaded: true,
    vault_uri: vaultUri,
    sha256: digest,
    stub,
  };
}

export function getMicroProfileToolNames() {
  return [...MICRO_PROFILE_TOOLS];
}

export function registerPack({ registerCapability }) {
  registerCapability('cache-context:assemble-prompt', assembleCacheSafePrompt);
  registerCapability('cache-context:offload-vault', offloadLargeOutputToVault);
  registerCapability('cache-context:micro-tools', getMicroProfileToolNames);
}
