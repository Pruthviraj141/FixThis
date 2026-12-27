import { type Context, type Geometry, type Rect } from './schema';
import { hasCredential, isPrivateContext, isPrivateElement, safeIdentifier, sanitizeText, sanitizeUrl } from './sanitize';

const layout = [
  'display', 'position', 'width', 'height', 'box-sizing', 'margin', 'padding', 'overflow',
  'flex-direction', 'flex-wrap', 'align-items', 'justify-content', 'gap', 'grid-template-columns',
] as const;
const details = [
  ...layout, 'inset', 'min-width', 'max-width', 'min-height', 'max-height', 'z-index',
  'flex', 'align-self', 'grid-column', 'grid-row', 'font-family', 'font-size', 'font-weight',
  'line-height', 'text-align', 'white-space', 'color', 'background-color', 'border',
  'border-radius', 'opacity', 'visibility', 'transform', 'pointer-events',
] as const;
const identifying = [
  'id', 'class', 'role', 'name', 'type', 'title', 'alt', 'data-testid', 'data-test', 'data-cy',
  'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-expanded', 'aria-pressed',
  'aria-selected', 'aria-checked', 'aria-disabled', 'aria-hidden', 'disabled', 'tabindex',
];

const tag = (element: Element) => element.localName.slice(0, 80);
const round = (n: number) => Math.round(n * 100) / 100;
const box = ({ x, y, width, height }: DOMRect): Rect =>
  ({ x: round(x), y: round(y), width: round(width), height: round(height) });

function computed(element: Element, properties: readonly string[]) {
  const style = getComputedStyle(element);
  const output: Record<string, string> = {};
  for (const property of properties) {
    const value = sanitizeText(style.getPropertyValue(property), 240);
    if (value) output[property] = value;
  }
  return output;
}

export function elementLabel(element: Element) {
  const id = element.id;
  const className = Array.from(element.classList).find(safeIdentifier);
  return tag(element) + (id && safeIdentifier(id) ? '#' + id : className ? '.' + className : '');
}

function selector(element: Element) {
  if (element.getRootNode() !== document) return null;
  const matches = (value: string) => {
    if (value.length > 350) return false;
    const results = document.querySelectorAll(value);
    return results.length === 1 && results[0] === element;
  };
  const part = (node: Element) => CSS.escape(node.localName);
  const candidates = (node: Element) => {
    const options: string[] = [];
    if (node.id && safeIdentifier(node.id)) options.push('#' + CSS.escape(node.id));
    for (const attribute of ['data-testid', 'data-test', 'data-cy', 'name']) {
      const value = node.getAttribute(attribute);
      if (value && safeIdentifier(value)) options.push(`[${attribute}="${CSS.escape(value)}"]`);
    }
    for (const cls of Array.from(node.classList).filter(safeIdentifier).slice(0, 4)) {
      options.push(part(node) + '.' + CSS.escape(cls));
    }
    options.push(part(node));
    return options;
  };
  for (const option of candidates(element)) if (matches(option)) return option;

  let path = '';
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (path) {
      for (const option of candidates(node)) {
        const anchored = option + ' > ' + path;
        if (matches(anchored)) return anchored;
      }
    }
    const peers = node.parentElement
      ? Array.from(node.parentElement.children).filter((peer) => peer.localName === node!.localName)
      : [];
    const segment = part(node) + (peers.length > 1 ? `:nth-of-type(${peers.indexOf(node) + 1})` : '');
    path = path ? segment + ' > ' + path : segment;
    if (path.length > 350) break;
    if (matches(path)) return path;
  }
  return null;
}

function safeAttributes(element: Element, privateContent: boolean) {
  const result: Record<string, string> = {};
  for (const name of identifying) {
    const value = element.getAttribute(name);
    if (value === null || (privateContent && ['title', 'alt', 'aria-label'].includes(name))) continue;
    result[name] = sanitizeText(value, 240);
  }
  for (const name of ['href', 'src']) {
    const value = element.getAttribute(name);
    if (!value || privateContent) continue;
    try {
      const url = sanitizeUrl(new URL(value, document.baseURI).href);
      if (url) result[name] = url.slice(0, 240);
    } catch { /* Skip malformed URLs. */ }
  }
  return result;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g,
  (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
const omitted = 'script,style,template,link,meta,noscript,[hidden],input[type="hidden"]';
const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'param', 'source', 'track', 'wbr']);

function visible(element: Element) {
  return getComputedStyle(element).visibility === 'visible' &&
    !element.matches(omitted) && (element.getClientRects().length > 0 || getComputedStyle(element).display === 'contents');
}

function snippet(element: Element, privateContent: boolean) {
  let nodes = 0;
  const fragments: string[] = [];
  const visibleText: string[] = [];
  let length = 0;
  const append = (part: string) => {
    fragments.push(part);
    length += part.length;
  };
  function visit(node: Element, depth: number, reserved: number) {
    if (++nodes > 36 || !visible(node)) return;
    const name = tag(node);
    const attributes = Object.entries(safeAttributes(node, privateContent || isPrivateElement(node)))
      .map(([key, value]) => ` ${key}="${escapeHtml(value)}"`).join('');
    const end = voidTags.has(name) ? '' : `</${name}>`;
    if (length + attributes.length + end.length + name.length + reserved + 2 > 2170 && depth) return;
    const opening = length + attributes.length + end.length + name.length + reserved + 2 <= 2170
      ? `<${name}${attributes}>` : `<${name}>`;
    append(opening);
    if (end && !privateContent && !isPrivateElement(node)) {
      if (depth < 4) {
        for (const child of node.childNodes) {
          const remaining = 2170 - length - end.length - reserved;
          if (nodes >= 36 || remaining < 20) break;
          if (child instanceof Element) visit(child, depth + 1, reserved + end.length);
          else if (child.nodeType === Node.TEXT_NODE && ++nodes <= 36) {
            const text = sanitizeText(child.textContent ?? '', Math.min(500, Math.floor((remaining - 2) / 6)));
            if (text) {
              visibleText.push(text);
              append(escapeHtml(text));
            }
          }
        }
      } else if (node.hasChildNodes() && length + reserved + end.length < 2170) append('…');
    }
    append(end);
  }
  visit(element, 0, 0);
  return {
    html: fragments.join('') || `<${tag(element)}>`,
    text: sanitizeText(visibleText.join(' '), 500),
  };
}

export function inspect(element: Element): Context {
  const root = element.getRootNode();
  const parent = element.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  const privateContent = isPrivateContext(element);
  const viewport = window.visualViewport;
  return {
    page: {
      url: sanitizeUrl(location.href),
      title: sanitizeText(document.title, 240),
      viewport: {
        width: round(viewport?.width ?? innerWidth),
        height: round(viewport?.height ?? innerHeight),
        devicePixelRatio,
      },
    },
    element: {
      tag: tag(element),
      ...snippet(element, privateContent),
      selector: selector(element),
      attributes: safeAttributes(element, privateContent),
      styles: computed(element, details),
      rect: box(element.getBoundingClientRect()),
      parent: parent ? { tag: tag(parent), styles: computed(parent, layout), rect: box(parent.getBoundingClientRect()) } : null,
      hints: window.customElements?.get(element.localName) ? { component: tag(element) } : undefined,
    },
  };
}

export function readGeometry(element: Element): Geometry {
  const visual = window.visualViewport;
  const viewport = {
    x: visual?.offsetLeft ?? 0, y: visual?.offsetTop ?? 0,
    width: innerWidth / (visual?.scale ?? 1), height: innerHeight / (visual?.scale ?? 1),
  };
  const selected = box(element.getBoundingClientRect());
  const masks: Rect[] = [];
  let visited = 0;
  function addMask(rect: Rect) {
    if (rect.width && rect.height && rect.x < selected.x + selected.width && rect.x + rect.width > selected.x &&
      rect.y < selected.y + selected.height && rect.y + rect.height > selected.y) masks.push(rect);
  }
  function scan(root: Node) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return node instanceof Element && node.matches(omitted)
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (++visited > 40_000 || masks.length > 280) {
        masks.splice(0, masks.length, selected);
        return false;
      }
      if (node instanceof Element) {
        if (isPrivateElement(node) || node.matches('iframe,object,embed')) {
          addMask(box(node.getBoundingClientRect()));
          // Continue through descendants to cover content overflowing the element.
        }
        if (node.shadowRoot && !scan(node.shadowRoot)) return false;
      } else if (node.textContent && (hasCredential(node.textContent) ||
        /https?:\/\/[^\s<>]*(?:[?#][^\s<>]+|@)/i.test(node.textContent))) {
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) addMask(box(rect));
      }
    }
    return true;
  }
  scan(document.documentElement);
  if (isPrivateContext(element)) masks.splice(0, masks.length, selected);
  return { element: selected, viewport, scrollX, scrollY, devicePixelRatio, masks };
}

export function elementAt(x: number, y: number): Element | null {
  let target = document.elementFromPoint(x, y);
  while (target?.shadowRoot) {
    const next = target.shadowRoot.elementFromPoint(x, y);
    if (!next || next === target) break;
    target = next;
  }
  return target;
}
