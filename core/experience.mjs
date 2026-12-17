import { makeError } from './config.mjs';

// Advisory only. The measuring host owns the evidence, context and any action.
// Keep only the two most recent distinct comparisons, in chronological order.
function requireShape(valid) {
  if (!valid) throw makeError('INVALID_COMPARISON', 'Expected a bounded, paired method comparison.');
}

function keys(value, fields) {
  requireShape(value && Object.keys(value).length === fields.length && fields.every(k => Object.hasOwn(value, k)));
}

const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const count = n => Number.isSafeInteger(n) && n >= 0;

function outcome(side) {
  keys(side, ['passed', 'rework', 'interventions']);
  requireShape(typeof side.passed === 'boolean' && count(side.rework) && count(side.interventions));
}

function measured(row) {
  keys(row, ['context', 'input', 'baseline', 'alternative', 'pairs']);
  const { pairs, baseline, alternative } = row;
  requireShape(digest(row.context) && digest(row.input) && Array.isArray(pairs) && pairs.length <= 31);
  outcome(baseline);
  outcome(alternative);
  requireShape(pairs.every(p => Array.isArray(p) && p.length === 2 && p.every(n => count(n) && n <= 1e12)));
  // A failed run can end before all paired measurements are available.
  if (!baseline.passed || !alternative.passed) return 'quality';
  requireShape(pairs.length >= 3 && pairs.length % 2 === 1);
  if (alternative.rework > baseline.rework || alternative.interventions > baseline.interventions) return 'burden';
  return improvement(pairs);
}

function improvement(pairs) {
  const median = side => pairs.map(p => p[side]).sort((a, b) => a - b)[pairs.length >> 1];
  const cost = median(0);
  const wins = pairs.filter(([a, b]) => b < a).length;
  return cost > 0 && median(1) * 10 <= cost * 9 && wins * 4 >= pairs.length * 3 ? 'gain' : 'inconclusive';
}

export function compareMethods(input) {
  keys(input, ['context', 'applicable', 'history']);
  const { context, applicable, history } = input;
  requireShape(digest(context) && typeof applicable === 'boolean' && Array.isArray(history) && history.length <= 2);
  const results = history.map(measured);
  const current = history.at(-1);
  const keep = reason => ({ advice: 'baseline', reason });
  if (!current) return keep('unmeasured');
  if (current.context !== context) return keep('changed');
  if (!current.baseline.passed) return { advice: 'neither', reason: 'invalid_baseline' };
  if (!applicable) return keep('inapplicable');
  if (results.at(-1) !== 'gain') return keep(results.at(-1));
  const prior = history.at(-2);
  const replicated = prior?.context === context && prior.input !== current.input && results[0] === 'gain';
  return replicated ? { advice: 'prefer', reason: 'replicated' } : { advice: 'trial', reason: 'single_input' };
}
