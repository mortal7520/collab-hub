import { moduleTokens, parseModule } from '../../kernel/ecmascript.mjs';

const blank = text => text.replace(/[^\r\n\u2028\u2029]/g, ' ');

// Preserve line breaks so that module structure and comments share one tokenization.
export function stripJsSource(source, mode = true) {
  const delimiters = mode === 'delims' || mode === 'structure';
  const parts = [];
  let last = 0;
  try {
    for (const token of moduleTokens(source)) {
      parts.push(blank(source.slice(last, token.start)));
      last = token.end;
      const raw = source.slice(token.start, last);
      const type = token.type.label;
      if (mode === false) parts.push(raw);
      else if (type === 'regexp') parts.push(mode === 'delims' ? '/0/' : '0');
      else if (type === 'string') parts.push(delimiters ? raw[0] + blank(raw.slice(1, -1)) + raw.at(-1) : blank(raw));
      else if (type === 'template' || type === 'invalidTemplate') parts.push(blank(raw));
      else if (type === '`') parts.push(delimiters ? raw : ' ');
      else if (type === '${') parts.push(delimiters ? '${' : '{');
      else parts.push(raw);
    }
  } catch (error) {
    // The structural merger also accepts non-JavaScript fragments.
    if (!(error instanceof SyntaxError)) throw error;
    return parts.join('') + source.slice(last);
  }
  return parts.join('') + blank(source.slice(last));
}

export function validModule(source) {
  try {
    parseModule(source);
    return true;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return false;
  }
}

export function plainInterpolation(code, binding, definition) {
  if (!code || !definition) return false;
  try {
    const initializer = text => {
      const [statement] = parseModule(text).body;
      const declarations = (statement?.declaration ?? statement)?.declarations;
      return declarations?.length === 1 ? declarations[0].init : null;
    };
    const value = initializer(definition), template = initializer(code);
    return value?.type === 'Literal' && !value.regex && template?.type === 'TemplateLiteral' &&
      template.expressions.every(expr => expr.type === 'Identifier' && expr.name === binding);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return false;
  }
}
