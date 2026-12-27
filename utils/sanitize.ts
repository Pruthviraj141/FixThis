import { sensitiveLabel } from './redaction';
export { hasCredential, redactSecrets, safeIdentifier, sanitizeText, sanitizeUrl } from './redaction';

export function isPrivateElement(element: Element) {
  if (element.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return true;
  return ['id', 'name', 'aria-label', 'class', 'data-testid', 'autocomplete'].some((name) =>
    sensitiveLabel.test(element.getAttribute(name) ?? ''),
  );
}

export function isPrivateContext(element: Element) {
  for (let node: Element | null = element; node; ) {
    if (isPrivateElement(node)) return true;
    const root = node.getRootNode();
    node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  return false;
}
