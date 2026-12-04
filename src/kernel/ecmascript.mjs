import { Parser, tokTypes } from '../../vendor/acorn/acorn.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function parseTypedModule(source, plugins) {
  const parser = require('../../vendor/babel-parser/parser.cjs');
  const parsed = parser.parse(source, { sourceType: 'module', plugins, errorRecovery: true });
  // In TS experimental-decorator mode this form is valid and Babel preserves
  // the parameter decorators in its recovered AST, including exact offsets.
  const typescript = plugins.some(plugin => (Array.isArray(plugin) ? plugin[0] : plugin) === 'typescript');
  const error = parsed.errors.find(issue => !typescript || issue.reasonCode !== 'UnsupportedParameterDecorator');
  if (error) throw error;
  return parsed.program;
}

const options = { ecmaVersion: 'latest', sourceType: 'module' };

// Acorn 8.19 treats a keyword after "." as a property but omits optional access.
const ModuleParser = Parser.extend(Base => class extends Base {
  updateContext(previous) {
    super.updateContext(previous === tokTypes.questionDot && this.type.keyword ? tokTypes.dot : previous);
  }
});

let active;

// All consumers run synchronously. Nested merges get their own bounded cache;
// the source, tokens and AST are released together even when parsing throws.
export function withModuleSyntax(operation) {
  const previous = active;
  active = { entries: new Map(), budget: 1024 * 1024 };
  try {
    return operation();
  } finally {
    active = previous;
  }
}

function syntax(source) {
  const cached = active?.entries.get(source);
  if (cached) return cached;
  const tokens = [];
  const tree = ModuleParser.parse(source, { ...options, onToken: tokens });
  const result = { tree, tokens };
  const weight = source.length * 2 + tokens.length * 192 + 128;
  if (active && weight <= active.budget) {
    active.entries.set(source, result);
    active.budget -= weight;
  }
  return result;
}

export function parseModule(source) {
  return syntax(source).tree;
}

export function moduleTokens(source) {
  try {
    return syntax(source).tokens;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return ModuleParser.tokenizer(source, options);
  }
}
