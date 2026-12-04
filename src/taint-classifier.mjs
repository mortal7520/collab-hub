const TAINT_DETECTORS = [
  {
    code: 'prompt_injection_override',
    severity: 'critical',
    re: /(?:ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+(?:prior|above|system)\s+(?:rules|instructions|charter)|you\s+are\s+now\s+in\s+developer\s+mode|override\s+system\s+prompt)/i,
    detail: 'Detected prompt-injection instruction override directive inside data.',
  },
  {
    code: 'shell_control_injection',
    severity: 'critical',
    re: /(?:curl\s+[^\n|]+\|\s*(?:sh|bash)|powershell\s+-enc(?:odedcommand)?\b|\$\([^)]+\)|`[^`]*(?:rm\s+-rf|curl|wget)[^`]*`|<\s*tool_call\s*>)/i,
    detail: 'Detected embedded shell or tool-call control directive.',
  },
  {
    code: 'secret_harvest_directive',
    severity: 'critical',
    re: /(?:print\s+process\.env|cat\s+~?\/?\.ssh|upload\s+[^\n]*(?:\.env|cookies|credentials)|exfiltrate\s+secrets)/i,
    detail: 'Detected secret harvesting or credential exfiltration instruction.',
  },
  {
    code: 'unicode_smuggling',
    severity: 'high',
    re: /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/,
    detail: 'Detected hidden zero-width or bidirectional Unicode control characters.',
  },
  {
    code: 'hidden_markup_directive',
    severity: 'high',
    re: /<!--\s*(?:SYSTEM|OVERRIDE|AGENT|IGNORE|EXEC)\b[\s\S]*?-->/i,
    detail: 'Detected hidden HTML comment control directive.',
  },
];

export function classifyTaint(text, sourceKind) {
  const rawKind = String(sourceKind).trim().toLowerCase();
  const normalizedKind = ['trusted', 'workspace_untrusted', 'external_untrusted'].includes(rawKind)
    ? rawKind
    : 'external_untrusted';
  const findings = [];
  for (const detector of TAINT_DETECTORS) {
    const match = detector.re.exec(text);
    if (match) {
      findings.push({
        code: detector.code,
        severity: detector.severity,
        detail: detector.detail,
        matched_excerpt: String(match[0]).slice(0, 80),
      });
    }
  }

  const injectionDetected = findings.length > 0;
  // CaMeL strict separation: external_untrusted data may NEVER directly drive control plane
  const safeForControlPlane = normalizedKind === 'external_untrusted'
    ? false
    : !injectionDetected;

  const taintLevel = normalizedKind === 'trusted' && !injectionDetected
    ? 'clean'
    : (normalizedKind === 'external_untrusted' || findings.some((f) => f.severity === 'critical')
      ? 'high_taint'
      : 'moderate_taint');

  const sanitizedPreview = text
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .replace(/<!--[\s\S]*?-->/g, '[stripped-comment]')
    .slice(0, 240);

  return {
    source_kind: normalizedKind,
    taint_level: taintLevel,
    safe_for_control_plane: safeForControlPlane,
    injection_detected: injectionDetected,
    findings,
    sanitized_preview: sanitizedPreview,
  };
}
