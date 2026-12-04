import { parseTypedModule } from '../../kernel/ecmascript.mjs';
const primitive = new Set(['StringLiteral', 'BooleanLiteral', 'NumericLiteral', 'BigIntLiteral', 'NullLiteral']);
const erased = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration']);

function* patternNames(node) {
  if (!node) return;
  if (node.type === 'Identifier') yield node.name;
  else if (node.type === 'RestElement') yield* patternNames(node.argument);
  else if (node.type === 'AssignmentPattern') yield* patternNames(node.left);
  else if (node.type === 'ArrayPattern') {
    for (const item of node.elements) yield* patternNames(item);
  } else if (node.type === 'ObjectPattern') {
    for (const property of node.properties) yield* patternNames(property.value ?? property.argument);
  }
}

// Babel accepts repeated exports in the TS grammar to accommodate overloads
// and declaration merging. Check the names that survive at runtime.
function validateRuntimeExports(program) {
  const names = new Map();
  function add(name, kind) {
    const previous = names.get(name);
    // Multiple enum declarations emit a single binding. A namespace can
    // augment an earlier namespace, enum, class or function of the same name.
    if (previous && !(previous === kind && kind === 'TSEnumDeclaration') &&
        !(kind === 'TSModuleDeclaration' && ['TSModuleDeclaration','TSEnumDeclaration','ClassDeclaration','FunctionDeclaration'].includes(previous))) {
      const error = new SyntaxError('Duplicate runtime export: '+name);
      error.code = 'DUPLICATE_RUNTIME_EXPORT';
      throw error;
    }
    names.set(name, kind);
  }
  for (const node of program.body) {
    if (node.exportKind === 'type') continue;
    const decl = node.declaration;
    if (decl?.declare || erased.has(decl?.type) || decl?.type === 'TSDeclareFunction') continue;
    if (node.type === 'ExportDefaultDeclaration') add('default', 'default');
    else if (node.type === 'ExportNamedDeclaration') {
      if (decl?.type === 'VariableDeclaration') {
        for (const binding of decl.declarations) for (const name of patternNames(binding.id)) add(name,decl.type);
      } else if (decl?.id?.type === 'Identifier') add(decl.id.name,decl.type);
      for (const spec of node.specifiers) if (spec.exportKind !== 'type') {
        add(spec.exported.name ?? spec.exported.value, spec.type);
      }
    }
  }
}

function inspect(source, plugins, validateExports = false) {
  const program = parseTypedModule(source, plugins);
  if (validateExports && !plugins.some(plugin => Array.isArray(plugin) && plugin[1].dts)) validateRuntimeExports(program);
  let extended = false, dynamicScope = false;
  const units = [], named = new Map();
  for (const node of program.body) {
    const decl = node.declaration ?? node;
    const variable = decl.type === 'VariableDeclaration' && decl.kind === 'const' && decl.declarations.length === 1
      ? decl.declarations[0] : null;
    const id = variable?.id ?? decl.id;
    const typeImport = node.type === 'ImportDeclaration' && node.importKind === 'type';
    const name = typeImport ? '\0import-type:' + node.source.value : id?.type === 'Identifier' ? id.name : null;
    if (typeImport) extended = true;
    const bindings = typeImport ? node.specifiers.map(specifier => specifier.local.name) : name ? [name] : [];
    const names = new Set(), stack = [node];
    while (stack.length) {
      const child = stack.pop();
      if (child.type.startsWith('TS') || child.type.startsWith('JSX')) extended = true;
      if (child.type === 'Identifier' || child.type === 'JSXIdentifier') {
        names.add(child.name);
        if (child.name === 'eval') dynamicScope = true;
      }
      for (const value of Object.values(child)) {
        if (Array.isArray(value)) {
          for (const item of value) if (item?.type) stack.push(item);
        } else if (value?.type) stack.push(value);
      }
    }
    const passive = !!name && !decl.decorators?.length && !decl.declare &&
      (typeImport || primitive.has(variable?.init?.type) || decl.type === 'FunctionDeclaration' || erased.has(decl.type));
    const unit = { name, names, bindings, passive, start: node.start, end: node.end, text: source.slice(node.start, node.end) };
    if (name) named.set(name, named.has(name) ? null : unit);
    units.push(unit);
  }
  return { source, units, named, extended, dynamicScope };
}

// Replay an independent edit onto the other branch, preserving the carrier's
// exact gaps, comments, directives, JSX text and original line endings.
function replay(base, edit, carrier, plugins) {
  if (edit.units.length < base.units.length) return null;
  const changes = new Map();
  let reconstructed = '', from = 0;
  for (const [i, before] of base.units.entries()) {
    const after = edit.units[i];
    if (before.text === after.text) continue;
    const other = carrier.named.get(before.name);
    if (!before.passive || !after.passive || before.name !== after.name ||
        base.named.get(before.name) !== before || edit.named.get(after.name) !== after ||
        !other || other.text !== before.text) return null;
    changes.set(before.name, after);
    reconstructed += base.source.slice(from, before.start) + after.text;
    from = before.end;
  }
  reconstructed += base.source.slice(from);
  if (!edit.source.startsWith(reconstructed)) return null;
  const tail = edit.source.slice(reconstructed.length);
  const additions = edit.units.slice(base.units.length);
  if (tail && (!additions.length || !/^[^\S\r\n]*[\r\n]/.test(tail))) return null;
  for (const added of additions) {
    if (!added.passive || added.start < reconstructed.length || carrier.named.has(added.name) ||
        base.named.has(added.name) || edit.named.get(added.name) !== added) return null;
    changes.set(added.name, added);
  }
  if (!changes.size) return null;
  // A changed binding observed at another top-level site can affect eager
  // execution, a type constraint or JSX. Preserve that interaction for review.
  const changedNames = new Map();
  for (const [name, changed] of changes) {
    for (const binding of [...changed.bindings, ...(base.named.get(name)?.bindings ?? [])]) changedNames.set(binding, name);
  }
  for (const version of [base, edit, carrier]) {
    if (version.dynamicScope) return null;
    for (const unit of version.units) for (const ref of unit.names) {
      if (changedNames.has(ref) && unit.name !== changedNames.get(ref)) return null;
    }
  }
  // Check outbound references as well. A type or a lazy function may depend
  // on a changed import, overload or another declaration through local helpers.
  const modified = new Set(), unchanged = new Set(carrier.units.map(u => u.text));
  const original = new Set(base.units.map(u => u.text));
  for (const [version, comparison] of [[base, unchanged], [carrier, original]]) {
    for (const unit of version.units) if (!comparison.has(unit.text)) {
      // Lazy function internals and erased declarations cannot mutate another
      // binding at module initialization. Their declared names can still change.
      for (const ref of unit.passive ? unit.bindings : unit.names) modified.add(ref);
    }
  }
  for (const changed of changes.values()) {
    const pending = new Set(changed.names);
    for (const ref of pending) {
      if (ref === changed.name) continue;
      if (modified.has(ref)) return null;
      const local = carrier.named.get(ref);
      if (local) for (const dependency of local.names) pending.add(dependency);
    }
  }
  const parts = [], expected = [];
  from = 0;
  for (const unit of carrier.units) {
    const text = changes.get(unit.name)?.text ?? unit.text;
    parts.push(carrier.source.slice(from, unit.start), text);
    expected.push(text);
    from = unit.end;
  }
  parts.push(carrier.source.slice(from), tail);
  for (const unit of additions) expected.push(unit.text);
  const merged = parts.join('');
  const actual = inspect(merged, plugins, true).units;
  return actual.length === expected.length && actual.every((unit, i) => unit.text === expected[i]) ? merged : null;
}

export function typedMerge(file, ...sources) {
  const plugins = [];
  if (/\.[cm]?tsx?$/i.test(file)) plugins.push(['typescript', { dts: /\.d\.[cm]?ts$/i.test(file), disallowAmbiguousJSXLike: /\.[cm]ts$/i.test(file) }]);
  if (/\.[jt]sx$/i.test(file)) plugins.push('jsx');
  let reason = 'interacting_typed_declarations';
  try {
    const [base, left, right] = sources.map(source => inspect(source, plugins));
    if (!base.extended && !left.extended && !right.extended) return null;
    const text = replay(base, right, left, plugins) ?? replay(base, left, right, plugins);
    if (text !== null) return { clean: true, merged_text: text, strategy: 'entity-3way', conflicts: [] };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    reason = error.code === 'DUPLICATE_RUNTIME_EXPORT' ? 'duplicate_runtime_export' : 'typed_module_syntax_invalid';
  }
  return { clean: false, merged_text: null, strategy: 'entity-3way', conflicts: [{ entity: 'module', reason }] };
}
