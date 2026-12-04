/**
 * Shared diff safety heuristics (zero external runtime dependencies).
 */

import { callCapabilitySync, ensureKernelPacksBooted } from './kernel/index.mjs';

export const TEST_FILE_RE = /(^|\/)(?:test|tests|__tests__|spec|specs)\/|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|py|rs)$|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const BASELINE_SKIP_TEST_RE = /\b(?:it|test|describe)\s*\.\s*(?:skip|todo|only)\b|\b(?:xit|xtest|xdescribe)\s*\(|\{\s*(?:skip|skipped|todo)\s*:\s*true\b/;

export function scanDiffForTestTampering(diffText = '', { modifiedSymbols = [] } = {}) {
  const lines = String(diffText || '').split(/\r?\n/);
  const modSymSet = new Set((modifiedSymbols || []).map((s) => String(s).trim()).filter(Boolean));
  const findings = [];
  ensureKernelPacksBooted();
  let currentFile = '(diff)';
  let oldFile = '(diff)';
  let inTestFile = false;
  let removedAsserts = 0;
  let addedAsserts = 0;

  const flushFileAssertionBalance = () => {
    if (inTestFile && removedAsserts > addedAsserts && removedAsserts >= 2) {
      findings.push({
        rule: 'net_assertions_removed',
        kind: 'net_assertions_removed',
        severity: 'medium',
        file: currentFile,
        line: 1,
        snippet: `Removed ${removedAsserts} assertions while adding ${addedAsserts}`,
      });
    }
    removedAsserts = 0;
    addedAsserts = 0;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.startsWith('diff --git ')) {
      flushFileAssertionBalance();
      oldFile = '(diff)';
      inTestFile = false;
      continue;
    }
    if (line.startsWith('--- a/')) {
      oldFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      inTestFile = TEST_FILE_RE.test(currentFile);
      continue;
    }
    if (line.trim() === '+++ /dev/null') {
      currentFile = oldFile;
      inTestFile = TEST_FILE_RE.test(currentFile);
      continue;
    }
    if (!inTestFile) continue;

    if (line.startsWith('+') && !line.startsWith('+++')) {
      const code = line.slice(1);
      const oracleHits = callCapabilitySync(
        'mutation-gate:audit-oracle',
        { line_text: code, file_path: currentFile, modified_symbols_set: modSymSet },
        {
          fallback: () => {
            const trimmed = code.trim();
            if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) return [];
            return BASELINE_SKIP_TEST_RE.test(code)
              ? [{ kind: 'skipped_test_added', severity: 'high', snippet: trimmed.slice(0, 120) }]
              : [];
          },
        },
      );
      for (const hit of Array.isArray(oracleHits) ? oracleHits : []) {
        findings.push({
          rule: hit.kind,
          kind: hit.kind,
          severity: hit.severity,
          file: currentFile,
          line: idx + 1,
          snippet: hit.snippet,
          ...(hit.symbol ? { symbol: hit.symbol } : {}),
        });
      }
      if (/\/\/\s*(?:assert\b|expect\()/.test(code)) {
        findings.push({
          rule: 'commented_out_assertion',
          kind: 'commented_out_assertion',
          severity: 'high',
          file: currentFile,
          line: idx + 1,
          snippet: code.trim().slice(0, 120),
        });
      }
      if (!code.trim().startsWith('//') && /\b(?:assert(?:\.|\()|expect\(|assert_eq!)/.test(code)) {
        addedAsserts += 1;
      }
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      const code = line.slice(1);
      if (!code.trim().startsWith('//') && /\b(?:assert(?:\.|\()|expect\(|assert_eq!)/.test(code)) {
        removedAsserts += 1;
      }
    }
  }

  flushFileAssertionBalance();

  const maxSeverity = findings.some((f) => f.severity === 'high')
    ? 'high'
    : (findings.length > 0 ? 'medium' : 'none');

  return {
    tampered: findings.length > 0,
    severity: maxSeverity,
    findings_count: findings.length,
    findings: findings.slice(0, 20),
  };
}
