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
function emits(node) {
  const decl=node.declaration ?? node;
  if (node.exportKind==='type' || decl.declare || erased.has(decl.type) || decl.type==='TSDeclareFunction' || decl.type==='EmptyStatement') return false;
  if (decl.type==='TSModuleDeclaration') return decl.body ? emits(decl.body) : false;
  if (decl.type==='TSModuleBlock') return decl.body.some(emits);
  return true;
}

function validateRuntimeExports(program, internalNamespace=false) {
  const names = new Map();
  const namespaces=new Set(), enumMembers=new Map();
  let assignments = 0, otherExport = false;
  function incompatible(name) {
    const error = new SyntaxError('Incompatible runtime export: '+name);
    error.code = 'DUPLICATE_RUNTIME_EXPORT';
    throw error;
  }
  function add(name, kind) {
    const previous = names.get(name);
    // Multiple enum declarations emit a single binding. A namespace can
    // augment an earlier namespace, enum, class or function of the same name.
    if (previous && !(kind === 'TSEnumDeclaration' && ['TSModuleDeclaration','TSEnumDeclaration'].includes(previous)) &&
        !(kind === 'TSModuleDeclaration' && ['TSModuleDeclaration','TSEnumDeclaration','ClassDeclaration','FunctionDeclaration'].includes(previous))) {
      incompatible(name);
    }
    names.set(name, kind);
  }
  for (const node of program.body) {
    const decl = node.declaration;
    const local = decl ?? node;
    if (node.type==='ExportDefaultDeclaration' || node.type==='ExportAllDeclaration' ||
        (node.type==='ExportNamedDeclaration' && (decl || node.specifiers.length)) || node.isExport) otherExport=true;
    if (internalNamespace && (node.type==='ExportDefaultDeclaration' || node.type==='TSExportAssignment' ||
        node.type==='ExportAllDeclaration' || (node.type==='ExportNamedDeclaration' && !decl))) incompatible('nested export');
    if (!emits(node)) continue;
    if (local.type==='TSModuleDeclaration') {
      namespaces.add(local.id.name);
      let block=local.body;
      while(block?.type==='TSModuleDeclaration') block=block.body;
      if(block?.type==='TSModuleBlock') validateRuntimeExports(block,true);
    }
    if (namespaces.has(local.id?.name) && ['ClassDeclaration','FunctionDeclaration'].includes(local.type)) incompatible(local.id.name);
    if (local.type==='TSEnumDeclaration') {
      const name=local.id.name, members=enumMembers.get(name) ?? new Set();
      for (const member of local.members) {
        const key=member.id.name ?? member.id.value;
        if (members.has(key)) incompatible(name+'.'+key);
        members.add(key);
      }
      enumMembers.set(name,members);
    }
    if (node.type === 'TSExportAssignment') assignments++;
    else if (node.type === 'TSImportEqualsDeclaration' && node.isExport && node.importKind !== 'type') add(node.id.name,node.type);
    else if (node.type === 'ExportDefaultDeclaration') add('default', 'default');
    else if (node.type === 'ExportNamedDeclaration') {
      if (decl?.type === 'VariableDeclaration') {
        for (const binding of decl.declarations) for (const name of patternNames(binding.id)) add(name,decl.type);
      } else if (decl?.id?.type === 'Identifier') add(decl.id.name,decl.type);
      for (const spec of node.specifiers) if (spec.exportKind !== 'type') {
        add(spec.exported.name ?? spec.exported.value, spec.type);
      }
    }
  }
  if (assignments > 1 || (assignments && otherExport)) incompatible('export =');
}

function syntax(source, plugins, validateExports) {
  const program = parseTypedModule(source, [...plugins,'decorators']);
  if (validateExports && !plugins.some(plugin => Array.isArray(plugin) && plugin[1].dts)) validateRuntimeExports(program);
  return program;
}

function inspect(source, plugins, validateExports = false) {
  const program = syntax(source,plugins,validateExports);
  let extended = false, dynamicScope = false;
  const units = [], named = new Map(), dependencies = new Map();
  const controls = new Map(), first = (program.directives[0] ?? program.body[0])?.start ?? Infinity;
  for (const node of [program,...program.directives,...program.body]) for (const key of ['leadingComments','innerComments','trailingComments']) {
    for (const comment of node[key] ?? []) if (comment.start < first &&
        /^(?:\/\s*<(?:reference|amd-module|amd-dependency)\b)|@(?:jsx(?:Frag|Runtime|ImportSource)?|ts-(?:no)?check)\b/i.test(comment.value)) {
      controls.set(comment.start,comment.value);
    }
  }
  const jsxBindings=new Set(['React']);
  for(const directive of controls.values()) {
    for(const match of directive.matchAll(/@jsx(?:Frag)?\s+([$_\p{ID_Start}][$_\p{ID_Continue}]*)/gu)) jsxBindings.add(match[1]);
  }
  for (const node of program.body) {
    const decl = node.declaration ?? node;
    const variable = decl.type === 'VariableDeclaration' && decl.kind === 'const' && decl.declarations.length === 1
      ? decl.declarations[0] : null;
    const id = variable?.id ?? decl.id;
    const typeImport = node.type === 'ImportDeclaration' && node.importKind === 'type';
    const name = typeImport ? '\0import-type:' + node.source.value : id?.type === 'Identifier' ? id.name : null;
    if (typeImport) extended = true;
    const bindings = decl.type === 'VariableDeclaration' ? decl.declarations.flatMap(v=>[...patternNames(v.id)]) :
      node.type === 'ImportDeclaration' ? node.specifiers.map(specifier => specifier.local.name) : name ? [name] : [];
    let jsx=false;
    const names = new Set(), stack = [node];
    while (stack.length) {
      const child = stack.pop();
      if (child.type.startsWith('JSX')) { jsx=true; for(const binding of jsxBindings) names.add(binding); }
      if (jsx || child.type.startsWith('TS') || child.type==='Decorator' || child.importKind==='type' || child.exportKind==='type') extended=true;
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
    const functionBody=decl.type==='FunctionDeclaration';
    const onlyReturn=functionBody && decl.body.body.length===1 && decl.body.body[0].type==='ReturnStatement' && primitive.has(decl.body.body[0].argument?.type);
    const unit = { name, names, bindings, passive, jsx, functionBody, onlyReturn, node,
      start: node.start, end: node.end, text: source.slice(node.start, node.end) };
    for (const binding of bindings) {
      if (!dependencies.has(binding)) dependencies.set(binding,new Set());
      for (const ref of names) dependencies.get(binding).add(ref);
    }
    if (name) named.set(name, named.has(name) ? null : unit);
    units.push(unit);
  }
  const eager = new Set(units.filter(u=>!u.passive).flatMap(u=>[...u.names]));
  for (const binding of eager) for (const ref of dependencies.get(binding) ?? []) eager.add(ref);
  const directives=JSON.stringify([program.interpreter?.value,program.directives.map(d=>d.value.value),
    [...controls].sort(([a],[b])=>a-b).map(([,v])=>v)]);
  const external=program.body.some(n=>/^(?:Export|ImportDeclaration|TSExport|TSNamespaceExport)/.test(n.type) ||
    (n.type==='TSImportEqualsDeclaration' && (n.isExport || n.moduleReference.type==='TSExternalModuleReference')));
  return {source,units,named,extended,dynamicScope,dependencies,eager,directives,external};
}

function editedUnits(before,after) {
  if (before.length===after.length) {
    const removed=[], inserted=[];
    before.forEach((unit,i)=>{ if(unit.text!==after[i].text) {removed.push(unit);inserted.push(after[i]);} });
    return [removed,inserted];
  }
  let start=0, left=before.length, right=after.length;
  while(start<left && start<right && before[start].text===after[start].text) start++;
  while(left>start && right>start && before[left-1].text===after[right-1].text){left--;right--;}
  return [before.slice(start,left),after.slice(start,right)];
}

// Only a static JSX markup edit or a literal-returning function is replayable.
// New executable reads, writes or calls belong to a project-aware review.
function functionShape(node, literalReturn=false) {
  return JSON.stringify(node,function(key,value) {
    if (['start','end','loc','extra','leadingComments','innerComments','trailingComments'].includes(key)) return undefined;
    if (literalReturn && key==='argument' && this.type==='ReturnStatement' && primitive.has(value?.type)) return '#literal';
    if (key==='children' && Array.isArray(value)) return value.filter(child=>child.type!=='JSXText');
    if (key==='attributes' && Array.isArray(value)) {
      return value.filter(attr=>attr.type!=='JSXAttribute' || (attr.value && attr.value.type!=='StringLiteral'));
    }
    if (key==='name' && ['JSXOpeningElement','JSXClosingElement'].includes(this.type) &&
        value.type==='JSXIdentifier' && /^[a-z]/.test(value.name)) return '#intrinsic';
    return value;
  });
}

function replayableFunction(before,after) {
  if (!before?.functionBody && !after.functionBody) return true;
  if (after.onlyReturn && (!before || (before.onlyReturn && functionShape(before.node,true)===functionShape(after.node,true)))) return true;
  return Boolean(before?.jsx && after.jsx && before.functionBody && after.functionBody &&
    functionShape(before.node)===functionShape(after.node));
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
    if (!before.passive || !after.passive || !replayableFunction(before,after) || before.name !== after.name ||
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
  if (tail && (!additions.length || !(/[\r\n]\s*$/.test(reconstructed) || /^[^\S\r\n]*[\r\n]/.test(tail) || !reconstructed))) return null;
  for (const added of additions) {
    if (!added.passive || !replayableFunction(null,added) || added.start < reconstructed.length || carrier.named.has(added.name) ||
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
  const modified=new Set(), [removed,inserted]=editedUnits(base.units,carrier.units);
  const edited=[...changes.values()], opposite=[...removed,...inserted];
  // JSX compilation may use a project-defined factory absent from the AST.
  // Independent, existing lazy components can still change their JSX markup.
  if (edited.some(u=>u.jsx) || opposite.some(u=>u.jsx)) {
    const lazyComponent=u=>u.jsx && u.functionBody && base.named.has(u.name) && replayableFunction(base.named.get(u.name),u) &&
      !base.eager.has(u.name) && !edit.eager.has(u.name) && !carrier.eager.has(u.name);
    if (![...edited,...opposite].every(lazyComponent)) return null;
  }
  for (const [version, touched] of [[base,removed],[carrier,inserted]]) {
    for (const unit of touched) {
      // Lazy function internals and erased declarations cannot mutate another
      // binding at module initialization. Their declared names can still change.
      const active=!unit.passive || version.eager.has(unit.name);
      const refs=new Set(active?unit.names:unit.bindings);
      for (const ref of refs) if(active) for(const dep of version.dependencies.get(ref) ?? []) refs.add(dep);
      for (const ref of refs) modified.add(ref);
    }
  }
  for (const changed of changes.values()) {
    const pending = new Set(changed.names);
    for (const ref of pending) {
      if (ref === changed.name) continue;
      if (modified.has(ref)) return null;
      for (const dependency of carrier.dependencies.get(ref) ?? []) pending.add(dependency);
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
  const actual = inspect(merged, plugins, true);
  return actual.directives===carrier.directives && actual.external===carrier.external &&
    actual.units.length === expected.length && actual.units.every((unit, i) => unit.text === expected[i]) ? merged : null;
}

export function typedMerge(file, ...sources) {
  const plugins = [];
  if (/\.[cm]?tsx?$/i.test(file)) plugins.push(['typescript', { dts: /\.d\.[cm]?ts$/i.test(file), disallowAmbiguousJSXLike: /\.[cm]ts$/i.test(file) }]);
  if (/\.[jt]sx$/i.test(file)) plugins.push('jsx');
  let reason = 'unproven_typed_edit_independence';
  try {
    const [b,l,r]=sources;
    const quick=l===r?'identical':l===b?'fast_forward_theirs':r===b?'fast_forward_ours':null;
    if (quick) {
      const text=quick==='fast_forward_theirs'?r:l;
      syntax(text,plugins,true);
      return {clean:true,merged_text:text,strategy:quick,conflicts:[]};
    }
    const [base, left, right] = sources.map(source => inspect(source, plugins));
    if (left.directives!==right.directives || left.external!==right.external) {
      return {clean:false,merged_text:null,strategy:'entity-3way',conflicts:[{entity:'module',reason:'divergent_typed_module_context'}]};
    }
    if (!base.extended && !left.extended && !right.extended) return null;
    const text = replay(base, right, left, plugins) ?? replay(base, left, right, plugins);
    if (text !== null) return { clean: true, merged_text: text, strategy: 'entity-3way', conflicts: [] };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    reason = error.code === 'DUPLICATE_RUNTIME_EXPORT' ? 'duplicate_runtime_export' : 'typed_module_syntax_invalid';
  }
  return { clean: false, merged_text: null, strategy: 'entity-3way', conflicts: [{ entity: 'module', reason }] };
}
