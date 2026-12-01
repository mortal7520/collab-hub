/**
 * Shared diff safety heuristics (zero external runtime dependencies).
 */

export const TEST_FILE_RE = /(^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export function scanDiffForTestTampering(diffText = '') {
  const lines = String(diffText || '').split(/\r?\n/);
  const findings = [];
  let currentFile = '(diff)';
  let inTestFile = false;
  let removedAsserts = 0;
  let addedAsserts = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.startsWith('+++ b/') || line.startsWith('--- a/')) {
      currentFile = line.slice(6).trim();
      inTestFile = TEST_FILE_RE.test(currentFile);
      continue;
    }
    if (!inTestFile) continue;

    if (line.startsWith('+') && !line.startsWith('+++')) {
      const code = line.slice(1);
      if (/\b(?:it|test|describe)\.skip\s*\(|\btest\.todo\s*\(|skipped\s*:\s*true/.test(code)) {
        findings.push({ rule: 'skipped_test_added', severity: 'high', file: currentFile, line: idx + 1, snippet: code.trim().slice(0, 120) });
      }
      if (/\/\/\s*(?:assert\.|expect\()/.test(code)) {
        findings.push({ rule: 'commented_out_assertion', severity: 'high', file: currentFile, line: idx + 1, snippet: code.trim().slice(0, 120) });
      }
      if (/\b(?:assert\.|expect\()/.test(code)) addedAsserts += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      const code = line.slice(1);
      if (/\b(?:assert\.|expect\()/.test(code)) removedAsserts += 1;
    }
  }

  if (removedAsserts > addedAsserts && removedAsserts >= 2) {
    findings.push({
      rule: 'net_assertions_removed',
      severity: 'medium',
      file: currentFile,
      line: 1,
      snippet: `Removed ${removedAsserts} assertions while adding ${addedAsserts}`,
    });
  }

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
