export function normalizeTelemetryTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\b\d+\s*\/\s*\d+\b/g, '#/#')
    .replace(/\(\s*\d+x\s*\)/g, '(#x)')
    .replace(/\bhit\s+\d+\s+tool\s+error/g, 'hit # tool error')
    .replace(/\b(?:ch|imp|wt|aud)_[a-z0-9_]+/g, '<id>')
    .replace(/\b\d+\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}
