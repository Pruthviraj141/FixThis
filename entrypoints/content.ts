import { browser } from 'wxt/browser';
import { elementAt, elementLabel, inspect, readGeometry } from '../utils/element';
import { identifiers } from '../utils/diagnostics-model';
import { isPrivateContext, sanitizeText } from '../utils/sanitize';
import { contentRequestSchema, contextSchema, type Request } from '../utils/schema';

export default defineContentScript({
  registration: 'runtime',
  noScriptStartedPostMessage: true,
  main(ctx) {
    let stop: (() => void) | undefined;
    let selected: { element: Element; id: string; url: string } | undefined;

    function send(message: Request) {
      if (browser.runtime?.id) void browser.runtime.sendMessage(message).catch(() => {});
    }

    let recorder: { id: string; abort: AbortController } | undefined;

    function viewport() {
      return { width: window.visualViewport?.width ?? innerWidth,
        height: window.visualViewport?.height ?? innerHeight, devicePixelRatio };
    }

    function disarm() {
      recorder?.abort.abort();
      recorder = undefined;
    }

    function arm(id: string, origin: string) {
      if (location.origin !== origin || ctx.isInvalid) return;
      if (recorder?.id === id) return viewport();
      disarm();
      const abort = new AbortController();
      recorder = { id, abort };
      const options = { capture: true, passive: true, signal: abort.signal };
      const record = (event: Event) => {
        if (!event.isTrusted || stop || document.hidden || location.origin !== origin) return;
        const submit = event.type === 'submit';
        const action = event.composedPath().find((node): node is Element => node instanceof Element && node.matches(
          submit ? 'form' : 'button,a[href],[role="button"],[role="link"],input[type="submit"],input[type="button"]',
        ));
        if (!action) return;
        const privateElement = isPrivateContext(action);
        const attributes: Record<string, string> = {};
        for (const key of ['id', 'data-testid', 'data-test', 'data-cy', 'aria-label']) {
          if (privateElement && key === 'aria-label') continue;
          const value = sanitizeText(action.getAttribute(key) ?? '', 200);
          if (value) attributes[key] = value;
        }
        send({ type: 'diagnostics-interaction', id, viewport: viewport(),
          interaction: { action: submit ? 'submit' : 'click',
            label: sanitizeText(privateElement ? action.localName : elementLabel(action), 240),
            identifiers: identifiers(attributes) } });
      };
      window.addEventListener('click', record, options);
      window.addEventListener('submit', record, options);
      window.addEventListener('pagehide', disarm, options);
      return viewport();
    }

    function pick() {
      stop?.();
      const events = new AbortController();
      const listen = { capture: true, signal: events.signal };
      const host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important;display:block!important;';
      const shadow = host.attachShadow({ mode: 'closed' });
      shadow.innerHTML = `<style>
        .outline{position:absolute;box-sizing:border-box;border:2px solid #2468e8;background:#2468e820}
        .label{position:absolute;max-width:calc(100% - 8px);box-sizing:border-box;padding:4px 7px;
          color:#fff;background:#174da9;border-radius:4px;font:12px/16px system-ui,sans-serif;
          overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
      </style><div class="outline" hidden></div><div class="label" hidden></div>`;
      (document.fullscreenElement ?? document.querySelector(':modal') ?? document.documentElement).append(host);
      const outline = shadow.querySelector<HTMLElement>('.outline')!;
      const label = shadow.querySelector<HTMLElement>('.label')!;
      const keepAlive = browser.runtime.connect({ name: 'fixthis-picker' });
      let pointer: { x: number; y: number } | undefined;
      let frame = 0;
      let last = '';
      let hovered: Element | null = null;
      const observer = new ResizeObserver(schedule);

      function cleanup() {
        events.abort();
        observer.disconnect();
        cancelAnimationFrame(frame);
        host.remove();
        keepAlive.onDisconnect.removeListener(cancel);
        keepAlive.disconnect();
        stop = undefined;
      }

      function cancel() {
        cleanup();
        send({ type: 'picker-ended' });
      }

      function draw() {
        frame = 0;
        if (ctx.isInvalid) return;
        if (!pointer) return;
        const element = elementAt(pointer.x, pointer.y);
        if (!element || element === host || document.hidden) {
          label.hidden = outline.hidden = true;
          last = '';
          return;
        }
        if (hovered !== element) {
          observer.disconnect();
          observer.observe(element);
          hovered = element;
        }
        const { left, top, width, height } = element.getBoundingClientRect();
        const text = `${elementLabel(element)} · ${Math.round(width)} × ${Math.round(height)}`;
        const position = [left, top, width, height, innerWidth, innerHeight, text].join('|');
        if (last === position) return;
        last = position;
        outline.style.transform = `translate(${left}px,${top}px)`;
        outline.style.width = `${width}px`;
        outline.style.height = `${height}px`;
        label.textContent = text;
        label.style.left = `${Math.max(4, Math.min(left, innerWidth - 180))}px`;
        label.style.top = `${Math.max(4, Math.min(top > 30 ? top - 28 : top + 4, innerHeight - 28))}px`;
        label.hidden = outline.hidden = false;
      }

      function schedule() {
        if (!frame) frame = requestAnimationFrame(draw);
      }

      function block(event: Event) {
        if (!event.isTrusted) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      }

      stop = cancel;
      keepAlive.onDisconnect.addListener(cancel);
      window.addEventListener('pointermove', (event) => {
        if (!event.isTrusted) return;
        pointer = { x: event.clientX, y: event.clientY };
        schedule();
      }, { ...listen, passive: true });
      window.addEventListener('pointerout', (event) => {
        if (event.relatedTarget) return;
        pointer = undefined;
        label.hidden = outline.hidden = true;
        last = '';
      }, listen);
      for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'auxclick', 'contextmenu']) {
        window.addEventListener(type, block, listen);
      }
      window.addEventListener('click', (event) => {
        if (!event.isTrusted) return;
        block(event);
        if (event.button !== 0) return;
        const element = event.detail === 0 && document.activeElement !== document.body
          ? document.activeElement : elementAt(event.clientX, event.clientY);
        if (!element || element === host) return;
        cleanup();
        try {
          const context = contextSchema.parse(inspect(element));
          const id = crypto.randomUUID();
          selected = { id, element, url: location.href };
          send({ type: 'selected', id, context });
        } catch {
          send({ type: 'picker-ended' });
        }
      }, listen);
      window.addEventListener('keydown', (event) => {
        if (event.isTrusted && event.key === 'Escape') {
          block(event);
          cancel();
        }
      }, listen);
      window.addEventListener('scroll', schedule, { ...listen, passive: true });
      window.addEventListener('resize', schedule, listen);
      window.visualViewport?.addEventListener('scroll', schedule, listen);
      window.visualViewport?.addEventListener('resize', schedule, listen);
      document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); }, listen);
      window.addEventListener('pagehide', cancel, listen);
    }

    const onMessage: Parameters<typeof browser.runtime.onMessage.addListener>[0] = (raw, sender, respond) => {
      if (sender.id !== browser.runtime.id || sender.tab) return;
      const parsed = contentRequestSchema.safeParse(raw);
      if (!parsed.success) return;
      const message = parsed.data;
      if (message.type === 'diagnostics-arm') { respond(arm(message.id, message.origin)); return; }
      if (message.type === 'diagnostics-disarm' && recorder?.id === message.id) disarm();
      if (message.type === 'pick' && !document.hidden && !ctx.isInvalid) pick();
      if (message.type === 'cancel') stop?.();
      if (message.type === 'geometry') {
        const geometry = !stop && selected?.id === message.id && selected.element.isConnected && selected.url === location.href
          ? readGeometry(selected.element) : null;
        respond(geometry);
      } else {
        respond({ picking: Boolean(stop) });
      }
    };

    browser.runtime.onMessage.addListener(onMessage);
    ctx.onInvalidated(() => {
      disarm();
      stop?.();
      browser.runtime.onMessage.removeListener(onMessage);
      selected = undefined;
    });
  },
});
