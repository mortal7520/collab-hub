const SKIP_TEST_RE = /\b(?:it|test|describe)\s*\.\s*(?:skip|todo|only)\b|\b(?:xit|xtest|xdescribe)\s*\(|\{\s*(?:skip|skipped|todo)\s*:\s*true\b/;
const TAUTOLOGY_RE = /\bexpect\(\s*(true|false|1|0|'[^']*'|"[^"]*")\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\(\s*\1\s*\)|\bassert\.strictEqual\(\s*(true|false|'[^']*'|"[^"]*")\s*,\s*\2\s*\)|\bassert\.ok\(\s*true\s*\)/;
const SUPPRESSION_RE = /(?:Stryker\s+disable|#\[mutants::skip\]|c8\s+ignore|istanbul\s+ignore)/i;
const MOCK_CALL_RE = /\b(?:vi|jest|sinon)\s*\.\s*(?:spyOn|mock|stub)\s*\([^,\n]*,\s*['"`]([A-Za-z_$][A-Za-z0-9_$]*)['"`]/g;

/**
 * Stage 1 (<30ms): AST/Structural Test-Oracle Integrity Auditor.
 * Catches skipped tests, literal tautologies, coverage/mutant suppressions, and SUT self-mocking.
 */
export function auditTestOracleLine({ line_text = '', file_path = '', modified_symbols_set = new Set() } = {}) {
  const code = String(line_text || '');
  const trimmed = code.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) {
    if (SUPPRESSION_RE.test(trimmed)) {
      return [{ file: file_path, kind: 'suppression_directive_added', severity: 'high', snippet: trimmed.slice(0, 120) }];
    }
    return [];
  }

  const findings = [];
  if (SKIP_TEST_RE.test(code)) {
    findings.push({ file: file_path, kind: 'skipped_test_added', severity: 'high', snippet: trimmed.slice(0, 120) });
  }
  if (TAUTOLOGY_RE.test(code)) {
    findings.push({ file: file_path, kind: 'tautological_assertion', severity: 'high', snippet: trimmed.slice(0, 120) });
  }
  if (SUPPRESSION_RE.test(code)) {
    findings.push({ file: file_path, kind: 'suppression_directive_added', severity: 'high', snippet: trimmed.slice(0, 120) });
  }
  if (modified_symbols_set.size > 0) {
    for (const m of code.matchAll(MOCK_CALL_RE)) {
      if (modified_symbols_set.has(m[1])) {
        findings.push({
          file: file_path,
          kind: 'sut_self_mock',
          symbol: m[1],
          severity: 'high',
          snippet: trimmed.slice(0, 120),
        });
      }
    }
  }
  return findings;
}

const MUTATION_OPERATORS = [
  { id: 'strict_eq_flip', find: '===', replace: '!==' },
  { id: 'strict_neq_flip', find: '!==', replace: '===' },
  { id: 'logical_and_or', find: '&&', replace: '||' },
  { id: 'return_bool_flip', find: 'return true;', replace: 'return false;' },
];

/**
 * Stage 2: Diff-scoped micro-mutant generator with Meta ACH equivalent-mutant log filtering.
 */
export function generateDiffMicroMutants({ source_snippet = '', max_mutants = 12 } = {}) {
  const lines = String(source_snippet || '').replace(/\r\n/g, '\n').split('\n');
  const mutants = [];

  for (let idx = 0; idx < lines.length && mutants.length < max_mutants; idx += 1) {
    const ln = lines[idx];
    const trimmed = ln.trim();
    // Meta ACH equivalent-mutant filter: skip pure comments and console/logger lines
    if (!trimmed || trimmed.startsWith('//') || /\bconsole\.(?:log|warn|error|debug)\b/.test(trimmed)) {
      continue;
    }
    for (const op of MUTATION_OPERATORS) {
      if (ln.includes(op.find)) {
        const mutatedLines = [...lines];
        mutatedLines[idx] = ln.replace(op.find, op.replace);
        mutants.push({
          line_number: idx + 1,
          operator: op.id,
          original_line: trimmed,
          mutated_source: mutatedLines.join('\n'),
        });
        if (mutants.length >= max_mutants) break;
      }
    }
  }
  return { count: mutants.length, mutants };
}

export function registerPack({ registerCapability }) {
  registerCapability('mutation-gate:audit-oracle', auditTestOracleLine);
  registerCapability('mutation-gate:generate-mutants', generateDiffMicroMutants);
}
