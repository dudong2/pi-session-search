const rules: [RegExp, string][] = [
  [
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/gi,
    "[REDACTED]",
  ],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED]"],
  [
    /\b(?:sk-|gh[pousr]_|github_pat_|glpat-|npm_|xox[baprs]-)[A-Za-z0-9_-]{12,}/g,
    "[REDACTED]",
  ],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi, "Bearer [REDACTED]"],
  [
    /(\b(?:api[_-]?key|access[_-]?token|password|secret)\s*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s"',;]+)/gi,
    "$1[REDACTED]",
  ],
];

export function redact(value: string): string {
  for (const [pattern, replacement] of rules)
    value = value.replace(pattern, replacement);
  return value;
}

// Preserve the position of calls among public text blocks. If a call falls
// inside a redacted span, place it after the replacement.
export function redactWithOffsets(value: string, offsets: number[]) {
  for (const [pattern, replacement] of rules) {
    let next = 0;
    let shift = 0;
    value = value.replace(pattern, (match, ...args: (string | number)[]) => {
      const start = Number(args.at(-2));
      const end = start + match.length;
      const masked = replacement.replace("$1", () => String(args[0]));
      while (next < offsets.length && (offsets[next] ?? 0) <= end) {
        const offset = offsets[next] ?? 0;
        offsets[next++] = (offset <= start ? offset : start + masked.length) + shift;
      }
      shift += masked.length - match.length;
      return masked;
    });
    for (; next < offsets.length; next++)
      offsets[next] = (offsets[next] ?? 0) + shift;
  }
  return value;
}
