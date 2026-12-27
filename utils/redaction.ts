// Keep page-controlled values bounded before putting them in reports or storage.
const credentialPatterns = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi,
  /\b(?:authorization\s*:\s*)?(?:bearer|basic)\s+[a-z\d+/_.=~-]{8,}/gi,
  /\b(?:password|passwd|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|secret|credential|session[-_ ]?id|cookie|token)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s&,;<>]+)/gi,
  /\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:gh[pousr]_|github_pat_|sk[-_](?:live_|test_)?|xox[baprs]-)[\w-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g,
  /\b(?:[A-Fa-f0-9]{32,}|[A-Za-z0-9_+/=-]{32,})\b/g,
];
const urlPattern = /https?:\/\/[^\s<>"'`)]+/gi;
export const sensitiveLabel = /(?:pass(?:word|wd|code)|secret|credential|token|api[-_ ]?key|auth[-_ ]?key|session[-_ ]?id|private[-_ ]?key|one[-_ ]?time|(?:^|[-_ ])otp(?:$|[-_ ]))/i;

export function sanitizeUrl(value: string) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    const path = url.pathname.split('/').map((segment, i, parts) => {
      let decoded = segment;
      let previous = parts[i - 1] ?? '';
      try {
        decoded = decodeURIComponent(segment);
        previous = decodeURIComponent(previous);
      } catch { /* Keep malformed escape sequences inert. */ }
      return decoded && (sensitiveLabel.test(previous) || hasCredential(decoded) || decoded.includes('@'))
        ? 'redacted' : segment;
    }).join('/');
    return (url.origin + path).slice(0, 2048);
  } catch {
    return '';
  }
}

export function hasCredential(value: string) {
  return credentialPatterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(value);
  });
}

export function redactSecrets(value: string) {
  let clean = value.replace(/\b(?:authorization|proxy-authorization|set-cookie|cookie|x-api-key)[ \t]*:[^\r\n]*/gi, '[redacted]')
    .replace(urlPattern, sanitizeUrl);
  for (const pattern of credentialPatterns) clean = clean.replace(pattern, '[redacted]');
  return clean;
}

export function sanitizeText(value: string, limit: number) {
  const clean = redactSecrets(value.slice(0, Math.max(4096, limit * 4)));
  return clean.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\s]+/g, ' ').trim().slice(0, limit);
}

export function safeIdentifier(value: string) {
  return value.length <= 80 && !hasCredential(value) && !/[\s\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(value);
}

