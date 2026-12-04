import { moduleTokens, parseModule } from '../../kernel/ecmascript.mjs';

// A private literal declaration appended on one branch can be composed with
// another such suffix if neither name was visible to any base expression.
export function independentPrivateAdditions(base, ours, theirs) {
  if (!ours.startsWith(base) || !theirs.startsWith(base)) return null;
  const suffixes = [ours.slice(base.length), theirs.slice(base.length)];
  if (!suffixes.every(text => /^\s*[\r\n]/u.test(text))) return null;
  const names = new Set();
  try {
    const original = parseModule(base);
    for (const text of suffixes) {
      const tail = parseModule(text).body;
      if (!tail.length) return null;
      for (const statement of tail) {
        if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') return null;
        for (const declaration of statement.declarations) {
          const name = declaration.id.name, value = declaration.init;
          if (declaration.id.type !== 'Identifier' || value?.type !== 'Literal' || value.regex || names.has(name)) return null;
          names.add(name);
        }
      }
    }
    for (const token of moduleTokens(base)) {
      if (token.type.label === 'name' && (token.value === 'eval' || names.has(token.value))) return null;
    }
    const merged = ours + suffixes[1];
    const combined = parseModule(merged).body;
    if (original.body.length && combined[original.body.length - 1].end !== original.body.at(-1).end) return null;
    return merged;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}
