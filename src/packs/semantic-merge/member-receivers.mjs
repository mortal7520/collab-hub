import { plainInterpolation } from './source-lexing.mjs';
const CLOSER = new Map([[')', '('], [']', '['], ['}', '{']]);
const IDENT = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;

/**
 * Track the span that produces each receiver through grouping, calls and member
 * selections. A fresh data object stores bindings without dereferencing them;
 * the value of its field can originate anywhere inside that object expression.
 * Input excludes comments, literal bodies and lazy function bodies.
 */
export function eagerMemberReceivers(source, collectIdentifiers) {
  const tokens = [...source.matchAll(/\.\.\.|\?\.|[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*|\d+(?:\.\d+)?|[^\s]/gu)];
  const reads = [], frames = [];
  let value = null, fieldName = false, uncertain = false, inheritedRead = false;
  const readValue = (end) => {
    inheritedRead = true; // Only the data initializer can prove an own field.
    if (!value) { reads.push([0, source.length]); return; }
    if (value.opaque) uncertain = true;
    if (!value.fresh) reads.push([tokens[value.start].index, end]);
    value = { start: value.start, fresh: false, opaque: value.containsOpaque, containsOpaque: value.containsOpaque };
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i][0], next = tokens[i + 1]?.[0], parent = frames.at(-1);
    // Only plain named data properties/shorthands prove the first literal read
    // passive. Computed definitions, accessors, spreads and prototypes stay opaque.
    if (parent?.expectKey && token !== '}') {
      parent.plain &&= IDENT.test(token) && token !== '__proto__' && [':', ',', '}'].includes(next);
      parent.expectKey = false;
    }
    if (token === ',' && parent?.open === '{') parent.expectKey = true;
    if (token === '?.' && (next === '[' || next === '(')) continue;
    if (token === '.' || token === '?.') {
      readValue(tokens[i].index);
      fieldName = true;
      continue;
    }
    if (fieldName) { fieldName = false; continue; }
    if (token === '(' || token === '[' || token === '{') {
      const postfix = token !== '{' && value !== null;
      if (postfix && token === '[') readValue(tokens[i].index);
      frames.push({ open: token, index: i, start: postfix ? value.start : i, postfix,
        plain: true, expectKey: token === '{', containsOpaque: postfix && value.containsOpaque });
      value = null;
      continue;
    }
    if (CLOSER.has(token)) {
      const frame = frames.pop();
      if (frame?.open !== CLOSER.get(token)) { value = null; continue; }
      const literal = !frame.postfix && frame.open !== '(';
      const singleGrouped = !frame.postfix && frame.open === '(' && value?.start === frame.index + 1;
      const containsOpaque = frame.containsOpaque || (literal && !frame.plain);
      const fresh = literal ? frame.plain : singleGrouped && value.fresh;
      const opaque = literal ? !frame.plain : singleGrouped ? value.opaque : containsOpaque;
      value = { start: frame.start, fresh, opaque, containsOpaque };
      if (containsOpaque && frames.length) frames.at(-1).containsOpaque = true;
      continue;
    }
    value = /^[$_\d\p{ID_Start}'"\x60]/u.test(token) ? { start: i } : null;
  }

  // A long chain can contain many overlapping receiver spans. Scan their union.
  const refs = new Set();
  const spans = [];
  for (const span of reads.sort((a, b) => a[0] - b[0])) {
    const prev = spans.at(-1);
    if (prev && prev[1] >= span[0]) prev[1] = Math.max(prev[1], span[1]);
    else spans.push(span);
  }
  for (const [from, to] of spans) {
    for (const id of collectIdentifiers(source.slice(from, to))) refs.add(id);
  }
  return { refs, uncertain, inheritedRead };
}

// Follow changes through local factories, closures and aliases, including cycles.
// Each branch bit can travel through a binding only once.
function importedOrigins(lines) {
  const bindings = new Map(), modules = [];
  for (const line of lines) {
    const match = /^import\s+(?:(.*?)\s+from\s+)?(["'][^"'\\]*["'])\s*;?$/u.exec(line);
    if (!match) { modules.push(line); continue; }
    const [, clause, source] = match;
    if (!modules.includes(source)) modules.push(source);
    if (!clause) continue;
    let head = clause.trim();
    const named = /\{([^{}]*)\}$/.exec(head);
    if (named) {
      for (const part of named[1].split(',').map(item => item.trim()).filter(Boolean)) {
        const [symbol, local = symbol] = part.split(/\s+as\s+/);
        if (!IDENT.test(symbol) || !IDENT.test(local)) { modules.push(line); break; }
        bindings.set(local, source + ':' + symbol);
      }
      head = head.slice(0, named.index).replace(/,\s*$/, '').trim();
    }
    const namespace = /\*\s+as\s+(\S+)$/.exec(head);
    if (namespace) {
      bindings.set(namespace[1], source + ':*');
      head = head.slice(0, namespace.index).replace(/,\s*$/, '').trim();
    }
    if (head && IDENT.test(head)) bindings.set(head, source + ':default');
    else if (head) modules.push(line);
  }
  return { bindings, modules: JSON.stringify(modules) };
}

function changedOrigins(bodyRefs, [base, ours, theirs], imports) {
  const masks = new Map(), dependents = new Map(), pending = [];
  for (const ref of new Set(imports.flatMap(entry => [...entry.bindings.keys()]))) {
    const original = imports[0].bindings.get(ref);
    masks.set(ref, Number(imports[1].bindings.get(ref) !== original) | (Number(imports[2].bindings.get(ref) !== original) << 1));
  }
  for (const [name, refs] of bodyRefs) {
    const baseCode = base.entities.get(name);
    let mask = Number(ours.entities.get(name) !== baseCode) | (Number(theirs.entities.get(name) !== baseCode) << 1);
    for (const ref of refs) {
      mask |= masks.get(ref) ?? 0;
    }
    masks.set(name, mask);
    if (mask) pending.push(name);
    for (const ref of refs) {
      if (!bodyRefs.has(ref) || ref === name) continue;
      if (!dependents.has(ref)) dependents.set(ref, []);
      dependents.get(ref).push(name);
    }
  }
  while (pending.length) {
    const ref = pending.pop();
    for (const dependent of dependents.get(ref) ?? []) {
      const old = masks.get(dependent), combined = old | masks.get(ref);
      if (combined !== old) { masks.set(dependent, combined); pending.push(dependent); }
    }
  }
  return masks;
}
// A proven own data field is only exposed to effects that can reach its binding.
// For inherited reads and opaque receivers, a factory, closure or prototype
// can share state without exposing an alias. No lexical separation is proved.
export function priorReceiverEffects(calls, bodyRefs, reads, opaqueReads, unknownRoots, branches, transfers, inheritedEffects, past, isClosedData) {
  const [base, ours, theirs] = branches;
  const passiveInterpolation = (reader, binding) => {
    const code = ours.entities.get(reader) === base.entities.get(reader) ? theirs.entities.get(reader) : ours.entities.get(reader);
    const definition = ours.entities.get(binding) ?? theirs.entities.get(binding);
    return plainInterpolation(code, binding, definition);
  };
  const ranks = [ours, theirs].map(branch => new Map(branch.order.map((name, index) => [name, index])));
  const mayPrecede = (caller, reader) => {
    caller = past.get(caller) ?? caller;
    const shared = ranks.filter(order => order.has(reader) && order.has(caller));
    return !shared.length || shared.some(order => order.get(caller) < order.get(reader));
  };
  // A read of an absent own property can run a getter installed earlier.
  // A later installation cannot retroactively make an earlier read effectful.
  const installers = [...calls.keys()].filter(caller => !inheritedEffects.has(caller));
  if (!ours.imports.length && !theirs.imports.length) {
    for (const reader of inheritedEffects) if (!installers.some(caller => mayPrecede(caller, reader))) calls.delete(reader);
  }
  const observed = new Set();
  for (const bindings of reads.values()) for (const binding of bindings) observed.add(binding);
  const effects = new Map();
  // A call or write can store one argument in another. Later operations on
  // either binding can reach the same object, including through its properties.
  const aliases = new Map();
  // Imports and globals may expose the same object through different names.
  const external = Symbol('external object');
  const origin = name => bodyRefs.has(name) ? name : external;
  for (const inputs of transfers) {
    const reachable = new Set([...inputs].map(origin));
    // A local callee can store arguments in a captured object or pass them
    // to another closure. Include its transitive local references in the transfer.
    for (const name of reachable) {
      for (const ref of bodyRefs.get(name) ?? []) reachable.add(origin(ref));
    }
    const [first, ...others] = reachable;
    for (const other of others) {
      if (!aliases.has(first)) aliases.set(first, new Set());
      if (!aliases.has(other)) aliases.set(other, new Set());
      aliases.get(first).add(other);
      aliases.get(other).add(first);
    }
  }
  const externalCalls = new Set();
  for (const [caller, inputs] of calls) {
    const pending = [...inputs].map(origin), seen = new Set([caller]);
    if (inheritedEffects.has(caller)) pending.push(external);
    while (pending.length) {
      const binding = pending.pop();
      if (seen.has(binding)) continue;
      seen.add(binding);
      if (binding === external) externalCalls.add(caller);
      if (observed.has(binding)) {
        if (!effects.has(binding)) effects.set(binding, new Set());
        effects.get(binding).add(caller);
      }
      for (const ref of bodyRefs.get(binding) ?? []) pending.push(origin(ref));
      for (const alias of aliases.get(binding) ?? []) pending.push(alias);
    }
  }
  const imports = branches.map(branch => importedOrigins(branch.imports));
  const masks = changedOrigins(bodyRefs, branches, imports);
  const importEdits = Number(imports[1].modules !== imports[0].modules) | (Number(imports[2].modules !== imports[0].modules) << 1);
  const crossBranch = (first, second) => Boolean((first & 1 && second & 2) || (first & 2 && second & 1));
  const directMask = name => Number(ours.entities.get(name) !== base.entities.get(name)) |
    (Number(theirs.entities.get(name) !== base.entities.get(name)) << 1);
  const helperConflict = bindings => {
    const pending = new Set(bindings);
    let changes = 0;
    for (const caller of pending) {
      const mask = directMask(caller);
      changes |= mask;
      if (changes === 3 && !isClosedData()) return true;
      for (const ref of bodyRefs.get(caller) ?? []) {
        if (ref === caller) continue;
        if (crossBranch(mask, masks.get(ref))) return true;
        if (bodyRefs.has(ref)) pending.add(ref);
      }
    }
    return false;
  };
  const result = new Map();
  for (const [reader, bindings] of reads) {
    const opaque = opaqueReads.has(reader);
    const candidates = new Set();
    if (!opaque) for (const binding of bindings) for (const caller of effects.get(binding) ?? []) candidates.add(caller);
    const prior = [];
    const edits = masks.get(reader);
    let unresolved = (opaque && crossBranch(edits, importEdits)) || [...unknownRoots.get(reader)].some(root => crossBranch(edits, masks.get(root)));
    if (opaque) {
      if (helperConflict(bindings)) unresolved = true;
      const initial = base.entities.get(reader);
      const direct = Number(ours.entities.get(reader) !== initial) | (Number(theirs.entities.get(reader) !== initial) << 1);
      if ([...bindings].some(binding => (base.entities.has(binding) || !passiveInterpolation(reader, binding)) && crossBranch(direct, masks.get(binding)))) unresolved = true;
    }
    for (const caller of opaque ? calls.keys() : candidates) {
      const original = past.get(caller);
      if (reader === (original ?? caller)) continue;
      if (!mayPrecede(caller, reader)) continue;
      if (original === undefined) prior.push(caller);
      const changes = original === undefined ? masks.get(caller) :
        Number(ours.entities.get(original) !== base.entities.get(original)) |
        (Number(theirs.entities.get(original) !== base.entities.get(original)) << 1);
      const callerEdits = changes | (externalCalls.has(caller) ? importEdits : 0);
      if (crossBranch(edits, callerEdits)) unresolved = true;
    }
    result.set(reader, { prior, unresolved });
  }
  return result;
}
