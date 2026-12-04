import { createHash } from 'node:crypto';
import { MAX_PROMPT_BYTES } from './config.mjs';

const sha = text => createHash('sha256').update(text, 'utf8').digest('hex');
const bytes = text => Buffer.byteLength(text, 'utf8');
function invalid(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_TURN_CONTEXT' });
}

export function readTurnContext(value, action, ephemeral) {
  if (value === undefined) return null;
  if (ephemeral || !['create', 'resume'].includes(action)) invalid('Turn context requires a persistent create or resume');
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['stable', 'dynamic', 'reanchor'].includes(key)) ||
      ['stable', 'dynamic'].some(key => !Object.hasOwn(value, key) || typeof value[key] !== 'string' || !value[key].isWellFormed()) ||
      (Object.hasOwn(value, 'reanchor') && typeof value.reanchor !== 'boolean')) {
    invalid('Supply stable and dynamic Unicode strings and an optional boolean reanchor');
  }
  if (bytes(value.stable) + bytes(value.dynamic) > MAX_PROMPT_BYTES) invalid('Turn context exceeds the configured prompt limit');
  return { stable: value.stable, dynamic: value.dynamic, identity: {
    version: 1, stable_sha256: sha(value.stable), dynamic_sha256: sha(value.dynamic), reanchor: value.reanchor === true,
  } };
}

function section(label, text) {
  return text.length ? label + ' replacement (' + bytes(text) + ' UTF-8 bytes)\n' + text : label + ' cleared';
}

export function frameTurnContext(context, prompt, previous) {
  if (!prompt.isWellFormed()) invalid('Structured task text must be well-formed Unicode');
  const { identity, stable, dynamic } = context;
  const standing = section('Standing user instructions', stable);
  const changing = section('Current task context', dynamic);
  const task = 'Task\n' + prompt;
  const full = [standing, changing, task].join('\n\n');
  const fullBytes = bytes(full);
  if (fullBytes > MAX_PROMPT_BYTES) invalid('Complete turn exceeds the configured prompt limit');
  let mode = 'anchor', wire = full;
  if (!identity.reanchor && previous?.version === identity.version && previous.stable_sha256 === identity.stable_sha256) {
    if (previous.dynamic_sha256 === identity.dynamic_sha256) {
      mode = 'unchanged';
      wire = prompt;
    } else {
      mode = dynamic ? 'update' : 'clear';
      wire = changing + '\n\n' + task;
    }
  }
  return { wire, full, receipt: { version: identity.version, stable_sha256: identity.stable_sha256,
    dynamic_sha256: identity.dynamic_sha256, mode, full_bytes: fullBytes, sent_bytes: bytes(wire) } };
}
