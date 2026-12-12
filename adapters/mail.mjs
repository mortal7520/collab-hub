import path from 'node:path';
import { PKG_VERSION, resolveRuntimeConfig } from '../core/config.mjs';

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isValidJsonRpcErrorObject(err) {
  return isPlainObject(err) && Number.isInteger(err.code) && typeof err.message === 'string';
}

function isValidJsonRpcResponse(m, reqId) {
  if (!isPlainObject(m) || m.jsonrpc !== '2.0' || m.id !== reqId) return false;
  const hasResult = Object.hasOwn(m, 'result');
  const hasError = Object.hasOwn(m, 'error');
  if (hasResult === hasError) return false; // JSON-RPC 2.0 §5: exclusively result OR error
  return hasError ? isValidJsonRpcErrorObject(m.error) : isPlainObject(m.result);
}

function parseSseDataEvents(raw) {
  // WHATWG SSE §9.2.5-9.2.6: stream-leading BOM is already validated once by parseJsonRpcResponse;
  // normalize CRLF & lone CR to LF, process only line-terminator-completed lines, dispatch on blank line, discard incomplete EOF event
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const completeLines = normalized.split('\n').slice(0, -1);
  const events = [];
  let eventType = '';
  let dataLines = [];
  for (const line of completeLines) {
    if (line === '') {
      if (dataLines.length > 0) {
        events.push({ eventType, data: dataLines.join('\n') });
        dataLines = [];
      }
      eventType = '';
      continue;
    }
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
    else if (field === 'event') eventType = value;
  }
  return events;
}

const JSON_PARSE_FAIL = Symbol('JSON_PARSE_FAIL');
const JSON_WS_ONLY_RE = /^[ \t\n\r]*$/;
const HTTP_TCHAR_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/;
const RFC9110_JSON_MEDIA_RE = /^application\/(?:json|[!#$%&'*+\-.^_`|~0-9A-Za-z]+\+json)$/;

function tryParseJsonStrict(text) {
  try {
    return JSON.parse(text);
  } catch {
    return JSON_PARSE_FAIL;
  }
}

function parseJsonValueSequence(text) {
  const s = String(text || '');
  const n = s.length;
  const values = [];
  let i = 0;
  const skipWs = () => {
    while (i < n && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i += 1;
  };
  const scanStringEnd = (start) => {
    let j = start + 1;
    while (j < n) {
      if (s[j] === '\\') { j += 2; continue; }
      if (s[j] === '"') return j + 1;
      j += 1;
    }
    return -1;
  };
  const scanContainerEnd = (start, openCh, closeCh) => {
    let depth = 0;
    let j = start;
    while (j < n) {
      const ch = s[j];
      if (ch === '"') {
        j = scanStringEnd(j);
        if (j === -1) return -1;
        continue;
      }
      if (ch === openCh) depth += 1;
      else if (ch === closeCh) {
        depth -= 1;
        if (depth === 0) return j + 1;
      }
      j += 1;
    }
    return -1;
  };
  while (true) {
    skipWs();
    if (i >= n) break;
    const ch = s[i];
    let end = -1;
    if (ch === '{') end = scanContainerEnd(i, '{', '}');
    else if (ch === '[') end = scanContainerEnd(i, '[', ']');
    else if (ch === '"') end = scanStringEnd(i);
    else {
      let j = i;
      while (j < n && !' \t\n\r{}[],:"'.includes(s[j])) j += 1;
      end = j > i ? j : -1;
    }
    if (end <= i) return { values, ok: false, consumed: i };
    const parsed = tryParseJsonStrict(s.slice(i, end));
    if (parsed === JSON_PARSE_FAIL) return { values, ok: false, consumed: i };
    values.push(parsed);
    i = end;
  }
  return { values, ok: true, consumed: i };
}

function collectNestedObjects(root, out, state = { count: 0, truncated: false }) {
  // P20 (H01): Explicit iterative stack traversal counting BOTH arrays and objects (zero recursion stack overflow!)
  if (!root || typeof root !== 'object') return;
  const stack = [root];
  while (stack.length > 0) {
    if (state.count >= 16384) {
      state.truncated = true;
      return;
    }
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    state.count += 1;
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i -= 1) {
        const item = cur[i];
        if (item && typeof item === 'object') stack.push(item);
      }
    } else {
      out.push(cur);
      const vals = Object.values(cur);
      for (let i = vals.length - 1; i >= 0; i -= 1) {
        const v = vals[i];
        if (v && typeof v === 'object') stack.push(v);
      }
    }
  }
}

function scanEmbeddedJsonObjects(text, out, walkState) {
  const s = String(text || '');
  const n = s.length;
  let i = 0;
  let probes = 0;
  while (i < n && !walkState.truncated) {
    const pos = s.indexOf('{', i);
    if (pos === -1) break;
    probes += 1;
    if (probes > 512) {
      walkState.truncated = true;
      break;
    }
    const seq = parseJsonValueSequence(s.slice(pos));
    if (seq.values.length > 0 && seq.consumed > 0) {
      for (const v of seq.values) collectNestedObjects(v, out, walkState);
      i = pos + seq.consumed;
      continue;
    }
    i = pos + 1;
  }
}

function isOws(ch) { return ch === ' ' || ch === '\t'; }
function isQdText(code) { return code === 0x09 || code === 0x20 || code === 0x21 || (code >= 0x23 && code <= 0x5b) || (code >= 0x5d && code <= 0x7e) || (code >= 0x80 && code <= 0xff); }
function isQuotedPairChar(code) { return code === 0x09 || code === 0x20 || (code >= 0x21 && code <= 0x7e) || (code >= 0x80 && code <= 0xff); }

function classifyMcpContentType(contentType) {
  if (typeof contentType !== 'string') return 'invalid';
  const s = contentType;
  const n = s.length;
  let i = 0;
  while (i < n && isOws(s[i])) i += 1;
  // RFC 9110 §8.3.1: media-type = type "/" subtype parameters
  const mtStart = i;
  while (i < n && HTTP_TCHAR_RE.test(s[i])) i += 1;
  if (i === mtStart || s[i] !== '/') return 'invalid';
  i += 1;
  const subStart = i;
  while (i < n && HTTP_TCHAR_RE.test(s[i])) i += 1;
  if (i === subStart) return 'invalid';
  const mediaType = s.slice(mtStart, i).toLowerCase();

  // RFC 9110 §5.6.6 / §5.6.4: parameters = *( OWS ";" OWS [ parameter ] ), ZERO OWS around '=', quoted-string may contain ';'
  while (i < n) {
    while (i < n && isOws(s[i])) i += 1;
    if (i >= n) break;
    if (s[i] !== ';') return 'invalid';
    i += 1;
    while (i < n && isOws(s[i])) i += 1;
    if (i >= n || s[i] === ';') continue;
    const keyStart = i;
    while (i < n && HTTP_TCHAR_RE.test(s[i])) i += 1;
    if (i === keyStart || s[i] !== '=') return 'invalid';
    i += 1;
    if (i >= n) return 'invalid';
    if (s[i] === '"') {
      i += 1;
      let closed = false;
      while (i < n) {
        const ch = s[i];
        if (ch === '"') { i += 1; closed = true; break; }
        if (ch === '\\') {
          if (i + 1 >= n || !isQuotedPairChar(s.charCodeAt(i + 1))) return 'invalid';
          i += 2;
          continue;
        }
        if (!isQdText(s.charCodeAt(i))) return 'invalid';
        i += 1;
      }
      if (!closed) return 'invalid';
    } else {
      const valStart = i;
      while (i < n && HTTP_TCHAR_RE.test(s[i])) i += 1;
      if (i === valStart) return 'invalid';
    }
    while (i < n && isOws(s[i])) i += 1;
    if (i < n && s[i] !== ';') return 'invalid';
  }

  if (mediaType === 'text/event-stream') return 'sse';
  if (RFC9110_JSON_MEDIA_RE.test(mediaType)) return 'json';
  return 'invalid';
}

function parseJsonRpcResponse(text, reqId, contentType = '') {
  const raw = String(text || '');
  // P22 (M02): Unified single stream-leading UTF-8 BOM strip; reject consecutive BOMs (\uFEFF\uFEFF...) for both JSON and SSE
  const noBom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  if (noBom.startsWith('\uFEFF')) return null;
  if (JSON_WS_ONLY_RE.test(noBom)) return null;
  const ctKind = classifyMcpContentType(contentType);
  if (ctKind === 'invalid') return null;
  const collectMatching = (val, out, eventType = '') => {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (isPlainObject(item) && item.id === reqId) out.push({ msg: item, eventType });
      }
    } else if (isPlainObject(val) && val.id === reqId) {
      out.push({ msg: val, eventType });
    }
  };
  const matches = [];
  if (ctKind === 'json') {
    // P21 (M01): Pass unmodified text directly to strict JSON.parse (rejects \f, \u00A0, etc.)
    const direct = tryParseJsonStrict(noBom);
    if (direct !== JSON_PARSE_FAIL && direct && typeof direct === 'object') collectMatching(direct, matches);
  } else {
    for (const ev of parseSseDataEvents(noBom)) {
      if (JSON_WS_ONLY_RE.test(ev.data)) continue;
      const msg = tryParseJsonStrict(ev.data);
      if (msg !== JSON_PARSE_FAIL && msg && typeof msg === 'object') collectMatching(msg, matches, ev.eventType);
    }
  }
  if (matches.length !== 1) return null;
  const { msg, eventType } = matches[0];
  if (eventType && eventType !== 'message') return null;
  return isValidJsonRpcResponse(msg, reqId) ? msg : null;
}

async function mailRpc(cfg, method, params, sessionId = null, timeoutMs = 8000) {
  const reqId = `ch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const res = await fetch(`${cfg.mailUrl}/mcp/`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const nextSid = res.headers.get('mcp-session-id') || sessionId;
  const isRedirect = res.status >= 300 && res.status < 400;
  const contentType = res.headers.get('content-type') || '';
  const buf = await res.arrayBuffer();
  let text = '';
  let decodeFailed = false;
  try {
    // P22 (M02): Preserve raw leading UTF-8 BOM bytes via ignoreBOM:true so parseJsonRpcResponse enforces at-most-1 BOM end-to-end
    text = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(buf);
  } catch {
    decodeFailed = true;
  }
  const parsed = (isRedirect || decodeFailed) ? null : parseJsonRpcResponse(text, reqId, contentType);
  const rpcError = (!isRedirect && parsed && Object.hasOwn(parsed, 'error')) ? parsed.error : null;
  const hasResultObject = Boolean(!isRedirect && parsed && !rpcError && Object.hasOwn(parsed, 'result') && isPlainObject(parsed.result));
  return {
    ok: Boolean(res.ok && hasResultObject),
    status: res.status,
    isRedirect,
    sessionId: nextSid,
    result: hasResultObject ? parsed.result : null,
    rpcError,
    error: rpcError || (!hasResultObject ? { message: isRedirect ? `Unexpected HTTP redirect (${res.status})` : 'Missing or invalid JSON-RPC 2.0 result' } : null),
  };
}

function isValidMcpAnnotations(ann) {
  if (!isPlainObject(ann)) return false;
  if (Object.hasOwn(ann, 'audience')) {
    if (!Array.isArray(ann.audience) || !ann.audience.every((a) => a === 'user' || a === 'assistant')) return false;
  }
  if (Object.hasOwn(ann, 'priority')) {
    if (typeof ann.priority !== 'number' || !Number.isFinite(ann.priority) || ann.priority < 0 || ann.priority > 1) return false;
  }
  return true;
}

function isValidMcpContentItem(item) {
  if (!isPlainObject(item) || typeof item.type !== 'string') return false;
  if (Object.hasOwn(item, 'annotations') && !isValidMcpAnnotations(item.annotations)) return false;
  // Negotiated MCP 2024-11-05 CallToolResult content union: TextContent | ImageContent | EmbeddedResource
  if (item.type === 'text') return typeof item.text === 'string';
  if (item.type === 'image') return typeof item.data === 'string' && typeof item.mimeType === 'string';
  if (item.type === 'resource') {
    const r = item.resource;
    if (!isPlainObject(r) || typeof r.uri !== 'string') return false;
    if (Object.hasOwn(r, 'mimeType') && typeof r.mimeType !== 'string') return false;
    const hasText = Object.hasOwn(r, 'text');
    const hasBlob = Object.hasOwn(r, 'blob');
    if (hasText === hasBlob) return false; // TextResourceContents | BlobResourceContents
    return hasText ? typeof r.text === 'string' : typeof r.blob === 'string';
  }
  return false;
}

function isValidCallToolResult(result) {
  if (!isPlainObject(result)) return false;
  if (Object.hasOwn(result, 'isError') && typeof result.isError !== 'boolean') return false;
  if (Object.hasOwn(result, '_meta') && !isPlainObject(result._meta)) return false;
  if (!Object.hasOwn(result, 'content') || !Array.isArray(result.content) || !result.content.every(isValidMcpContentItem)) {
    return false;
  }
  if (Object.hasOwn(result, 'structuredContent') && !isPlainObject(result.structuredContent)) return false;
  return true;
}

function collectNegativeFromTextStream(rawConcat, negativeObjects, walkState) {
  if (JSON_WS_ONLY_RE.test(rawConcat)) return { seq: { values: [], ok: true, consumed: rawConcat.length }, empty: true };
  const seq = parseJsonValueSequence(rawConcat);
  for (const v of seq.values) collectNestedObjects(v, negativeObjects, walkState);
  if (!seq.ok) scanEmbeddedJsonObjects(rawConcat, negativeObjects, walkState);
  return { seq, empty: false };
}

function collectTopLevelBusinessObjects(result, out, state) {
  if (!isPlainObject(result)) return;
  for (const [k, v] of Object.entries(result)) {
    if (k === 'content' || k === 'structuredContent') continue;
    if (v && typeof v === 'object') collectNestedObjects(v, out, state);
  }
}

function parseContentJsonEvidence(result, walkState = { count: 0, truncated: false }) {
  const rawContent = result?.content;
  const negativeObjects = [];
  const addNested = (v) => collectNestedObjects(v, negativeObjects, walkState);

  // P17-H03: Extract negative conflict/lease evidence even from abnormal non-array content containers (never grants positive evidence!)
  if (!Array.isArray(rawContent)) {
    let hasUnparsedText = false;
    if (typeof rawContent === 'string') {
      const { seq, empty } = collectNegativeFromTextStream(rawContent, negativeObjects, walkState);
      hasUnparsedText = (!empty && !seq.ok) || walkState.truncated;
    } else if (isPlainObject(rawContent)) {
      addNested(rawContent);
      if (typeof rawContent.text === 'string') {
        const { seq, empty } = collectNegativeFromTextStream(rawContent.text, negativeObjects, walkState);
        hasUnparsedText = (!empty && !seq.ok) || walkState.truncated;
      }
    }
    return { positiveObjects: [], negativeObjects, hasUnparsedText: hasUnparsedText || walkState.truncated };
  }

  const validShape = isValidCallToolResult(result);
  // P19 + P20 (H03): For invalid CallToolResult, build an order-preserving negative-only text sequence including items missing `type`,
  // recover embedded JSON after prose prefixes, and preserve unparsed status!
  if (!validShape) {
    const negOrderedTexts = [];
    for (const c of rawContent) {
      if (c && typeof c === 'object') addNested(c);
      if (!isPlainObject(c)) continue;
      if (typeof c.text === 'string') negOrderedTexts.push(c.text);
      else if (isPlainObject(c.resource) && typeof c.resource.text === 'string') negOrderedTexts.push(c.resource.text);
    }
    const negConcat = negOrderedTexts.join('');
    const { seq: negSeq, empty } = collectNegativeFromTextStream(negConcat, negativeObjects, walkState);
    if (!negSeq.ok && negOrderedTexts.length > 1) {
      for (const t of negOrderedTexts) {
        const p = tryParseJsonStrict(t);
        if (p !== JSON_PARSE_FAIL) addNested(p);
      }
    }
    return { positiveObjects: [], negativeObjects, hasUnparsedText: (!empty && !negSeq.ok) || walkState.truncated };
  }

  // P21 (H01): Also walk any nested/extra object subtrees on valid content items (and embedded resource text for negative evidence) under the shared walkState cap.
  for (const c of rawContent) {
    addNested(c);
    if (c.type === 'resource' && isPlainObject(c.resource) && typeof c.resource.text === 'string') {
      collectNegativeFromTextStream(c.resource.text, negativeObjects, walkState);
    }
  }

  // P20 (M01): Keep RAW untrimmed text strings without dropping non-JSON whitespace (e.g. \f U+000C, \u00A0);
  // positive authorization/release confirmation MUST parse rawConcat cleanly under strict RFC 8259 JSON grammar ONLY!
  const rawTexts = rawContent
    .filter((c) => isPlainObject(c) && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text);
  const rawConcat = rawTexts.join('');
  const { seq, empty } = collectNegativeFromTextStream(rawConcat, negativeObjects, walkState);
  if (empty) return { positiveObjects: [], negativeObjects, hasUnparsedText: walkState.truncated };
  if (!seq.ok && rawTexts.length > 1) {
    for (const t of rawTexts) {
      const p = tryParseJsonStrict(t);
      if (p !== JSON_PARSE_FAIL) addNested(p);
    }
  }
  const hasUnparsedText = !seq.ok || walkState.truncated;
  const positiveObjects = (!hasUnparsedText && seq.values.length > 0 && seq.values.every(isPlainObject)) ? seq.values : [];
  return { positiveObjects, negativeObjects, hasUnparsedText };
}

function hasBusinessFailure(obj) {
  if (!isPlainObject(obj)) return false;
  const st = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
  return obj.ok === false
    || obj.success === false
    || obj.released === false
    || (typeof obj.released === 'number' && (!Number.isInteger(obj.released) || obj.released < 0))
    || Boolean(obj.error)
    || st === 'error'
    || st === 'failed'
    || st === 'failure';
}

function hasPositiveReleaseConfirmation(obj) {
  if (!isPlainObject(obj)) return false;
  const st = typeof obj.status === 'string' ? obj.status.toLowerCase() : '';
  return obj.ok === true
    || obj.success === true
    || obj.released === true
    || (typeof obj.released === 'number' && Number.isInteger(obj.released) && obj.released >= 0)
    || Array.isArray(obj.released_ids)
    || st === 'ok'
    || st === 'released'
    || st === 'success';
}

function isToolPayloadFailure(result) {
  if (!isValidCallToolResult(result)) return true;
  if (result.isError === true) return true;
  const walkState = { count: 0, truncated: false };
  const { negativeObjects, hasUnparsedText } = parseContentJsonEvidence(result, walkState);
  if (hasUnparsedText) return true;
  const topNested = [];
  collectTopLevelBusinessObjects(result, topNested, walkState);
  const scNested = [];
  if (isPlainObject(result.structuredContent)) collectNestedObjects(result.structuredContent, scNested, walkState);
  if (walkState.truncated) return true;
  for (const p of [result, ...topNested, ...scNested, ...negativeObjects]) {
    if (hasBusinessFailure(p)) return true;
  }
  return false;
}

function isConfirmedReleaseSuccess(result) {
  if (isToolPayloadFailure(result)) return false;
  const { positiveObjects } = parseContentJsonEvidence(result);
  const payloads = [result.structuredContent, ...positiveObjects].filter(isPlainObject);
  return payloads.some(hasPositiveReleaseConfirmation);
}

function extractGrantedItem(g) {
  if (typeof g === 'string') {
    const key = normLeasePath(g);
    return key ? { valid: true, key } : { valid: false };
  }
  if (!isPlainObject(g) || hasBusinessFailure(g) || g.granted === false) return { valid: false };
  const hasPattern = Object.hasOwn(g, 'path_pattern');
  const hasPath = Object.hasOwn(g, 'path');
  // P17-H02: Require at least one explicit non-empty, non-'.' string path field
  if (!hasPattern && !hasPath) return { valid: false };
  if (hasPattern && (typeof g.path_pattern !== 'string' || !normLeasePath(g.path_pattern))) return { valid: false };
  if (hasPath && (typeof g.path !== 'string' || !normLeasePath(g.path))) return { valid: false };
  const key = hasPattern ? normLeasePath(g.path_pattern) : normLeasePath(g.path);
  if (hasPattern && hasPath && normLeasePath(g.path_pattern) !== normLeasePath(g.path)) return { valid: false };
  // P16-H01: acquireMailFileLease always requests exclusive: true — reject explicit exclusive: false or non-boolean exclusive
  if (Object.hasOwn(g, 'exclusive') && g.exclusive !== true) return { valid: false };
  return { valid: true, key };
}

function inspectGrantedArray(arr) {
  const keys = [];
  let valid = true;
  for (const g of arr) {
    const item = extractGrantedItem(g);
    if (!item.valid) valid = false;
    else keys.push(item.key);
  }
  const uniqSorted = [...new Set(keys)].sort();
  return { valid, keys: uniqSorted, sig: `${arr.length}:${JSON.stringify(uniqSorted)}` };
}

function extractLeaseOutcome(result) {
  if (!isPlainObject(result)) {
    return { granted: [], grantedKeys: [], conflicts: [], hasExplicitGranted: false, inconsistent: false };
  }
  const validShape = isValidCallToolResult(result);
  const walkState = { count: 0, truncated: false };
  const { positiveObjects, negativeObjects, hasUnparsedText } = parseContentJsonEvidence(result, walkState);
  const topHasLeaseFields = Object.hasOwn(result, 'granted') || Object.hasOwn(result, 'conflicts');
  // P21 (H01): Walk all top-level business field subtrees (excluding content/structuredContent) under the same iterative traversal cap
  const topNested = [];
  collectTopLevelBusinessObjects(result, topNested, walkState);
  const sc = isPlainObject(result.structuredContent) ? result.structuredContent : null;
  const scNested = [];
  if (sc) collectNestedObjects(sc, scNested, walkState);
  const positiveCandidates = validShape
    ? [...(topHasLeaseFields ? [result] : []), ...(sc ? [sc] : []), ...positiveObjects]
    : [];
  const seen = new Set();
  const uniqueAll = [...(topHasLeaseFields ? [result] : []), ...topNested, ...scNested, ...negativeObjects].filter((o) => {
    if (seen.has(o)) return false;
    seen.add(o);
    return true;
  });
  if (!uniqueAll.length) {
    return { granted: [], grantedKeys: [], conflicts: [], hasExplicitGranted: false, inconsistent: hasUnparsedText || walkState.truncated };
  }
  let inconsistent = hasUnparsedText || walkState.truncated;
  let sawAnyLeaseField = false;
  const allGrantedInspections = [];
  const allGrantedArrays = [];
  const conflictArrays = [];
  const allConflicts = [];
  for (const p of uniqueAll) {
    if (Object.hasOwn(p, 'granted')) {
      sawAnyLeaseField = true;
      if (Array.isArray(p.granted)) {
        const insp = inspectGrantedArray(p.granted);
        if (!insp.valid) inconsistent = true;
        allGrantedInspections.push(insp);
        allGrantedArrays.push(p.granted);
      } else {
        inconsistent = true;
      }
    }
    if (Object.hasOwn(p, 'conflicts')) {
      sawAnyLeaseField = true;
      if (Array.isArray(p.conflicts)) {
        conflictArrays.push(p.conflicts);
        allConflicts.push(...p.conflicts);
      } else {
        inconsistent = true;
      }
    }
  }
  // P17-H03: Invalid CallToolResult carrying any lease/conflict evidence MUST be classified inconsistent (never erase conflicts!)
  if (!validShape && sawAnyLeaseField) inconsistent = true;
  if (allGrantedInspections.length > 1) {
    const firstSig = allGrantedInspections[0].sig;
    if (allGrantedInspections.some((insp) => insp.sig !== firstSig)) inconsistent = true;
  }
  if (conflictArrays.length > 1) {
    const hasNonEmpty = conflictArrays.some((arr) => arr.length > 0);
    const hasEmpty = conflictArrays.some((arr) => arr.length === 0);
    if (hasNonEmpty && hasEmpty) inconsistent = true;
  }
  const positiveGrantedInspections = [];
  for (const p of positiveCandidates) {
    if (Object.hasOwn(p, 'granted') && Array.isArray(p.granted)) {
      positiveGrantedInspections.push(inspectGrantedArray(p.granted));
    }
  }
  // P17-H01 + P19: Nested fragment/object inside a joined JSON value cannot contribute positive authorization
  if (allGrantedInspections.length > positiveGrantedInspections.length) inconsistent = true;
  const hasExplicitGranted = validShape && !inconsistent && positiveGrantedInspections.length > 0;
  const grantedKeys = hasExplicitGranted ? positiveGrantedInspections[0].keys : [];
  const mergedGranted = (inconsistent || !validShape) ? allGrantedArrays.flat() : (allGrantedArrays[0] || []);
  return {
    granted: mergedGranted,
    grantedKeys,
    conflicts: allConflicts,
    hasExplicitGranted,
    inconsistent,
  };
}

export async function checkMailHubAvailable(cfg = resolveRuntimeConfig()) {
  try {
    const r = await mailRpc(cfg, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v11', version: PKG_VERSION } }, null, 3000);
    return { ok: r.ok, url: cfg.mailUrl, status: r.status };
  } catch (err) {
    return { ok: false, url: cfg.mailUrl, error: err.message };
  }
}

export function normLeasePath(p) {
  if (typeof p !== 'string' || p.includes('\0') || !p.trim()) return '';
  const slashNorm = p.replaceAll('\\', '/');
  // P20 (H02): Reject raw outer whitespace, absolute/drive paths, raw '..' traversal, raw whitespace-only/padded segments, and drive colons BEFORE normalize!
  if (slashNorm !== slashNorm.trim()) return '';
  if (slashNorm.startsWith('/') || /^[a-zA-Z]:/.test(slashNorm)) return '';
  const rawSegs = slashNorm.split('/');
  for (const seg of rawSegs) {
    if (seg === '') continue;
    if (seg === '..' || seg.trim() === '' || seg !== seg.trim() || seg.includes(':')) return '';
  }
  const norm = path.posix.normalize(slashNorm)
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/') || /^[a-zA-Z]:/.test(norm) || norm.includes(':')) {
    return '';
  }
  const segs = norm.split('/');
  if (segs.some((seg) => !seg || seg === '..' || seg.trim() === '' || seg !== seg.trim() || seg.includes(':'))) return '';
  return norm.toLowerCase();
}

export async function acquireMailFileLease(cfg = resolveRuntimeConfig(), { projectDir, paths = [], agentName = 'CollabHub', ttlSeconds = 1800, timeoutMs = 8000 } = {}) {
  const rawPaths = Array.isArray(paths) ? paths : [];
  if (!rawPaths.length) return { ok: true, skipped: true, reason: 'no_paths' };
  const reqKeys = [];
  const reqPaths = [];
  const seenKeys = new Set();
  for (const p of rawPaths) {
    if (typeof p !== 'string' || !p.trim()) {
      return { ok: false, skipped: true, reason: 'invalid_lease_path', granted: [], conflicts: [] };
    }
    const key = normLeasePath(p);
    if (!key) {
      return { ok: false, skipped: true, reason: 'invalid_lease_path', granted: [], conflicts: [] };
    }
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      reqKeys.push(key);
      reqPaths.push(p);
    }
  }
  let reservationAttempted = false;
  try {
    const init = await mailRpc(cfg, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v11', version: PKG_VERSION } }, null, timeoutMs);
    if (!init.ok) return { ok: false, skipped: true, reason: `mail_unavailable:${init.status}` };
    const humanKey = path.resolve(projectDir);
    await mailRpc(cfg, 'tools/call', { name: 'ensure_project', arguments: { human_key: humanKey } }, init.sessionId, timeoutMs);
    await mailRpc(cfg, 'tools/call', {
      name: 'register_agent',
      arguments: { project_key: humanKey, name: agentName, program: 'collab-hub', model: 'orchestrator' },
    }, init.sessionId, timeoutMs).catch(() => {});
    reservationAttempted = true;
    const res = await mailRpc(cfg, 'tools/call', {
      name: 'file_reservation_paths',
      arguments: { project_key: humanKey, agent_name: agentName, paths: reqPaths, ttl_seconds: ttlSeconds, exclusive: true, reason: 'collab-hub-v11 disjoint worktree' },
    }, init.sessionId, timeoutMs);
    const validToolResult = res.ok && isValidCallToolResult(res.result);
    const { granted, grantedKeys, conflicts, hasExplicitGranted, inconsistent } = extractLeaseOutcome(res.result);
    const toolFailed = validToolResult && isToolPayloadFailure(res.result);
    const grantedKeySet = new Set(grantedKeys);
    const allGranted = reqKeys.length > 0 && reqKeys.every((k) => grantedKeySet.has(k));
    const ok = Boolean(validToolResult && !toolFailed && !inconsistent && conflicts.length === 0 && allGranted);
    // P11-M01 + P13-M01 + P14-M01 + P15-H01 + P16-M01/M03: `inconsistent` and 3xx redirects take strict precedence over all confirmed-denial branches
    const confirmedNoUnknownGrant = Boolean(
      !inconsistent
      && !res.isRedirect
      && (
        res.rpcError
        || (validToolResult && res.result.isError === true)
        || (validToolResult && hasExplicitGranted)
      ),
    );
    const uncertainGrant = Boolean(!ok && !confirmedNoUnknownGrant);
    const reason = inconsistent
      ? 'inconsistent_lease_payload'
      : (conflicts.length ? 'lease_conflict' : (!ok ? (!validToolResult || toolFailed ? 'rpc_error' : 'incomplete_grant') : undefined));
    return {
      ok,
      tool: 'mcp-agent-mail:file_reservation_paths',
      session_id: init.sessionId,
      granted,
      conflicts,
      ...(uncertainGrant ? { uncertain_grant: true } : {}),
      ...(reason ? { reason } : {}),
      result: res.result,
    };
  } catch (err) {
    const msg = String(err?.message || err || 'mail_error');
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError' || /abort|timeout/i.test(msg);
    return {
      ok: false,
      skipped: true,
      uncertain_timeout: Boolean(reservationAttempted && isTimeout),
      uncertain_grant: Boolean(reservationAttempted),
      reason: msg,
    };
  }
}

export async function releaseMailFileLease(cfg = resolveRuntimeConfig(), { projectDir, paths = [], agentName = 'CollabHub', timeoutMs = 8000 } = {}) {
  try {
    const init = await mailRpc(cfg, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v11', version: PKG_VERSION } }, null, timeoutMs);
    if (!init.ok) return { ok: false, skipped: true };
    const res = await mailRpc(cfg, 'tools/call', {
      name: 'release_file_reservations',
      arguments: { project_key: path.resolve(projectDir), agent_name: agentName, ...(paths.length ? { paths } : {}) },
    }, init.sessionId, timeoutMs);
    const ok = Boolean(res.ok && isConfirmedReleaseSuccess(res.result));
    return { ok, tool: 'mcp-agent-mail:release_file_reservations', result: res.result, ...(ok ? {} : { reason: 'release_rpc_error' }) };
  } catch (err) {
    return { ok: false, skipped: true, reason: String(err?.message || err || 'mail_error') };
  }
}
