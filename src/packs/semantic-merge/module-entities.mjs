import { moduleTokens, parseModule } from '../../kernel/ecmascript.mjs';

function bindingNames(pattern, names) {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier': names.add(pattern.name); break;
    case 'AssignmentPattern': bindingNames(pattern.left, names); break;
    case 'RestElement': bindingNames(pattern.argument, names); break;
    case 'ArrayPattern': for (const item of pattern.elements) bindingNames(item, names); break;
    case 'ObjectPattern': for (const prop of pattern.properties) bindingNames(prop.value ?? prop.argument, names); break;
  }
}

export function entityReferences(source) {
  let root;
  try {
    root = parseModule(source);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  const refs = new Set(), pending = [[root, new Set()]];
  while (pending.length) {
    let [node, locals] = pending.pop();
    if (node.type === 'Identifier' && !locals.has(node.name)) refs.add(node.name);
    if (node.params || node.type === 'CatchClause' || node.type === 'BlockStatement' || ['ForStatement','ForInStatement','ForOfStatement'].includes(node.type)) {
      locals = new Set(locals);
      for (const param of node.params ?? []) bindingNames(param, locals);
      if (node.params && node.id) locals.add(node.id.name);
      if (node.param) bindingNames(node.param, locals);
      const loop = node.init ?? node.left;
      if (loop?.type === 'VariableDeclaration' && loop.kind !== 'var') {
        for (const item of loop.declarations) bindingNames(item.id, locals);
      }
      if (node.type === 'BlockStatement') for (const child of node.body) {
        if (child.type === 'VariableDeclaration') for (const item of child.declarations) bindingNames(item.id, locals);
        else if (child.type === 'FunctionDeclaration' || child.type === 'ClassDeclaration') locals.add(child.id.name);
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (!node.computed && (key === 'key' || key === 'property' && node.type === 'MemberExpression')) continue;
      if (key === 'exported' || node.source && node.type === 'ExportNamedDeclaration' && key === 'specifiers') continue;
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) pending.push([child, locals]);
      } else if (value?.type) pending.push([value, locals]);
    }
  }
  return refs;
}

// Attach only inter-statement trivia to adjacent entities. A newline inside a
// template literal or a comment never opens a second top-level declaration.
export function jsEntities(source, importPattern, entityPattern) {
  let statements;
  try {
    statements = parseModule(source).body;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  for (const token of moduleTokens(source)) {
    if (token.type.label === 'name' && source.slice(token.start, token.end).includes('\\')) return null;
  }
  const imports = [], entities = new Map(), order = [];
  const prefix = source.slice(0, statements[0]?.start ?? source.length).trimEnd();
  const add = (name, text) => { entities.set(name, text); order.push(name); };
  let seenCode = false, serial = 0;
  for (let i = 0; i < statements.length; i++) {
    const statement = statements[i];
    const gap = i ? source.slice(statements[i-1].end, statement.start).trimEnd() : '';
    const code = source.slice(statement.start, statement.end);
    const decl = statement.declaration ?? statement;
    if (statement.type === 'ImportDeclaration') {
      if (seenCode || gap || !importPattern.test(code)) return null;
      imports.push(code);
      continue;
    }
    seenCode = true;
    if (statement.type === 'ExportAllDeclaration' || decl.kind === 'var') return null;
    let name;
    if (statement.type === 'ExportDefaultDeclaration') name = '\0default';
    else if (decl.type === 'VariableDeclaration') {
      if (decl.declarations.some(d => d.id.type !== 'Identifier')) return null;
      name = decl.declarations[0].id.name;
    } else if (decl.type === 'ClassDeclaration' || decl.type === 'FunctionDeclaration') name = decl.id.name;
    else if (statement.type === 'ExportNamedDeclaration') name = '\0exp:' + source.slice(statement.start, statement.end);
    else name = '\0stmt:' + (++serial);
    if (!name.startsWith('\0') && entityPattern.exec(code)?.[2] !== name) return null;
    if (entities.has(name)) return null;
    if (gap) add('\0trivia:' + name, gap);
    add(name, code);
  }
  const tail = statements.length ? source.slice(statements.at(-1).end).trimEnd() : '';
  if (tail) add('\0trailing', tail);
  return { imports, entities, order, header: prefix };
}
export function orderedImports(base, left, right) {
  const same = (a, b) => a.length === b.length && a.every((line, i) => line === b[i]);
  if (same(left, right) || same(base, right)) return left;
  if (same(base, left)) return right;
  // Independent appended named bindings retain deterministic order; reject duplicate
  // module specifiers or competing side-effect/namespace/default imports.
  if (!base.every((line, i) => line === left[i] && line === right[i])) return null;
  const tails = [left.slice(base.length), right.slice(base.length)];
  const seen = new Set(base);
  const seenSpec = new Set();
  for (const line of base) {
    const m = /from\s+(['"])([^'"]+)\1/.exec(line);
    if (m) seenSpec.add(m[2]);
  }
  for (const tail of tails) for (const line of tail) {
    if (!/^import\s+\{/.test(line) || seen.has(line)) return null;
    const m = /from\s+(['"])([^'"]+)\1/.exec(line);
    if (!m || seenSpec.has(m[2])) return null;
    seenSpec.add(m[2]);
    seen.add(line);
  }
  tails.sort((a, b) => a[0] < b[0] ? -1 : 1);
  return base.concat(...tails);
}

// Evaluate only locally declared, immutable data and zero-argument literal
// functions. Map lookups represent proven own data fields; inherited reads fail.
export function closedDataModule(entities) {
  const functions = new Map(), variables = new Map(), declarations = [];
  const unknown = Symbol('unknown');
  for (const code of entities.values()) {
    let program;
    try { program = parseModule(code); }
    catch (error) { if (error instanceof SyntaxError) return false; throw error; }
    for (const statement of program.body) {
      const decl = statement.declaration ?? statement;
      if (decl.type === 'FunctionDeclaration' && !decl.async && !decl.generator && !decl.params.length &&
          decl.body.body.length === 1 && decl.body.body[0].type === 'ReturnStatement' &&
          decl.body.body[0].argument?.type === 'Literal' && !decl.body.body[0].argument.regex) {
        if (decl.id) functions.set(decl.id.name, decl.body.body[0].argument.value);
      } else if (decl.type === 'VariableDeclaration' && decl.kind === 'const') declarations.push(...decl.declarations);
      else return false;
    }
  }
  function value(node) {
    if (node?.type === 'Literal' && !node.regex) return node.value;
    if (node?.type === 'Identifier' && variables.has(node.name)) return variables.get(node.name);
    if (node?.type === 'CallExpression' && !node.arguments.length && !node.optional && functions.has(node.callee.name)) return functions.get(node.callee.name);
    if (node?.type === 'MemberExpression' && !node.computed && !node.optional) {
      const obj = value(node.object);
      if (obj instanceof Map && obj.has(node.property.name)) return obj.get(node.property.name);
    }
    if (node?.type === 'ArrayExpression') {
      const values = node.elements.map(value);
      if (!values.includes(unknown)) return new Map(values.map((v,i) => [String(i),v]));
    }
    if (node?.type === 'ObjectExpression') {
      const data = new Map();
      for (const prop of node.properties) {
        if (prop.type !== 'Property' || prop.kind !== 'init' || prop.method || prop.computed || prop.key.name === '__proto__' || prop.key.value === '__proto__') return unknown;
        const v = value(prop.value);
        if (v === unknown) return unknown;
        data.set(prop.key.name ?? String(prop.key.value), v);
      }
      return data;
    }
    return unknown;
  }
  for (const item of declarations) {
    const v = value(item.init);
    if (item.id.type !== 'Identifier' || v === unknown) return false;
    variables.set(item.id.name, v);
  }
  return true;
}
