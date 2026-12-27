import { browser, type Browser } from 'wxt/browser';
import { consoleEvidence, EventBuffer, fields, RequestTracker, safeExcerpt, type Fields } from './diagnostics-events';
import { diagnosticsKey, LIMITS, sessionSchema, viewportSchema, type DiagnosticRequest, type Session } from './diagnostics-model';
import { sanitizeText, sanitizeUrl } from './sanitize';

const originOf = (url?: string) => {
  const clean = url && sanitizeUrl(url);
  return clean ? new URL(clean).origin : '';
};

type Active = {
  session: Session; buffer: EventBuffer; network: RequestTracker; owned: boolean;
  frameId: string; loaderId: string; route: string; pageEvents: boolean; contexts: Map<number, string>; documentId?: string;
  initialization?: Promise<void>; finishing?: Promise<void>; recorder?: Promise<void>;
};

export function diagnosticsController(
  activeTab: (tabId: number, windowId: number) => Promise<Browser.tabs.Tab>,
  ensureContent: (tabId: number) => Promise<Browser.tabs.MessageSendOptions>,
) {
  let current: Session | null = null;
  let live: Active | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<unknown> = Promise.resolve();

  function persist() {
    clearTimeout(timer);
    timer = undefined;
    const snapshot = current && structuredClone(current);
    const write = writing.then(() => snapshot
      ? browser.storage.session.set({ [diagnosticsKey]: snapshot })
      : browser.storage.session.remove(diagnosticsKey));
    writing = write.catch(() => {});
    return write;
  }

  function checkpoint() {
    timer ??= setTimeout(() => void persist().catch(() => {}), LIMITS.checkpoint);
  }

  const ready = browser.storage.session.get(diagnosticsKey).then(async (data) => {
    current = sessionSchema.safeParse(data[diagnosticsKey]).data ?? null;
    if (current && ['recording', 'attaching', 'stopping'].includes(current.status)) {
      current.status = 'detached';
      current.endedAt = Date.now();
      current.limitations.push('Recording was interrupted by a service worker restart.');
      await browser.debugger.detach({ tabId: current.tabId }).catch(() => {});
      await browser.tabs.sendMessage(current.tabId, { type: 'diagnostics-disarm', id: current.id }, { frameId: 0 }).catch(() => {});
      await persist();
    }
  }).catch(() => { /* Local storage may be unavailable during extension shutdown. */ });

  const send = (record: Active, method: string, params?: Fields) =>
    browser.debugger.sendCommand({ tabId: record.session.tabId }, method, params);

  function arm(record: Active) {
    if (record.recorder || record.session.status !== 'recording') return;
    const { session } = record;
    const segment = session.segment;
    record.recorder = (async () => {
      const tab = await browser.tabs.get(session.tabId);
      if (originOf(tab.url) !== session.origin || (tab.pendingUrl && originOf(tab.pendingUrl) !== session.origin)) return;
      const target = await ensureContent(session.tabId);
      if (record !== live || session.status !== 'recording') return;
      const reply = await browser.tabs.sendMessage(session.tabId, {
        type: 'diagnostics-arm', id: session.id, origin: session.origin,
      }, target);
      const viewport = viewportSchema.safeParse(reply);
      if (!viewport.success || record !== live || session.status !== 'recording' || segment !== session.segment) return;
      record.documentId = target.documentId;
      session.viewport = viewport.data;
      checkpoint();
    })().catch(() => {
      const limitation = 'Interaction recording was unavailable on at least one document. The toolbar grants page access.';
      if (record === live && !session.limitations.includes(limitation)) {
        session.limitations.push(limitation);
        checkpoint();
      }
    }).finally(() => {
      record.recorder = undefined;
      if (record === live && session.segment !== segment) arm(record);
    });
  }

  function finish(record: Active, status: 'stopped' | 'error' | 'detached', note?: string) {
    if (record.finishing) return record.finishing;
    const { session } = record;
    session.status = 'stopping';
    session.endedAt = Date.now();
    if (note) session.limitations.push(note);
    record.buffer.trim(session.endedAt);
    checkpoint();
    record.finishing = (async () => {
      await record.initialization?.catch(() => {});
      await record.recorder;
      if (record.owned) {
        try {
          await browser.debugger.detach({ tabId: session.tabId });
        } catch {
          const targets = await browser.debugger.getTargets().catch(() => undefined);
          if (record.owned && (!targets || targets.some((target) => target.tabId === session.tabId && target.attached))) {
            session.status = 'error';
            const error = 'Chrome did not confirm detachment. Use Stop Diagnostics to retry or close the recording tab.';
            if (!session.limitations.includes(error)) session.limitations.push(error);
            await persist();
            return;
          }
        }
        record.owned = false;
      }
      await browser.tabs.sendMessage(session.tabId, { type: 'diagnostics-disarm', id: session.id }, { frameId: 0 }).catch(() => {});
      session.status = status;
      for (const event of session.events) if (event.payload.kind === 'network') delete event.payload.previewable;
      if (live === record) live = undefined;
      await persist();
    })().finally(() => { record.finishing = undefined; });
    return record.finishing;
  }

  function end(record: Active, status: 'stopped' | 'detached', note?: string) {
    void finish(record, status, note).catch(() => {});
  }

  async function start(tabId: number, windowId: number) {
    const tab = await activeTab(tabId, windowId);
    if (live) throw new Error('Stop the current diagnostics session before starting another.');
    const url = sanitizeUrl(tab.url ?? '');
    const origin = originOf(tab.url);
    if (!origin || url.startsWith('https://chromewebstore.google.com/') ||
        (tab.pendingUrl && originOf(tab.pendingUrl) !== origin)) {
      throw new Error('Open a regular website and click the FixThis toolbar icon to grant access.');
    }
    const session: Session = {
      version: 1, id: crypto.randomUUID(), tabId, origin, url, title: sanitizeText(tab.title ?? '', 240),
      status: 'attaching', startedAt: Date.now(), segment: 0, events: [], limitations: [], dropped: 0,
    };
    const buffer = new EventBuffer(session);
    const network = new RequestTracker(
      (evidence, now, segment) => buffer.push(evidence, now, segment),
      (seq, evidence, now) => buffer.replace(seq, evidence, now), () => { session.dropped++; },
    );
    const record: Active = { session, buffer, network, owned: false, frameId: '', loaderId: '', route: tab.url!,
      pageEvents: false, contexts: new Map() };
    live = record;
    current = session;
    let failure = 'Chrome could not attach. Close DevTools or any competing debugger, then try again.';
    record.initialization = (async () => {
      await persist();
      if (session.status !== 'attaching') return;
      await browser.debugger.attach({ tabId }, '1.3');
      record.owned = true;
      if (session.status !== 'attaching') return;
      failure = 'Chrome could not initialise required runtime or network diagnostics.';
      await send(record, 'Runtime.enable');
      await send(record, 'Network.enable', { maxTotalBufferSize: 512 * 1024, maxResourceBufferSize: LIMITS.previewBytes, maxPostDataSize: 0 });
      try {
        await send(record, 'Page.enable');
        record.pageEvents = true;
        const frame = fields(fields(fields(await send(record, 'Page.getFrameTree')).frameTree).frame);
        if (typeof frame.url === 'string' && originOf(frame.url) !== origin) throw new Error('origin changed');
        if (typeof frame.id === 'string') record.frameId = frame.id;
        if (typeof frame.loaderId === 'string') record.loaderId = frame.loaderId;
      } catch {
        record.pageEvents = false;
        session.limitations.push('Detailed page navigation events are unavailable. Tab updates still guard the recording origin.');
      }
      await send(record, 'Log.enable').catch(() => { session.limitations.push('Chrome Log events are unavailable. Runtime console and exceptions remain enabled.'); });
      const latest = await activeTab(tabId, windowId);
      if (originOf(latest.url) !== origin || (latest.pendingUrl && originOf(latest.pendingUrl) !== origin)) {
        failure = 'The tab left the authorised origin while diagnostics were attaching.';
        throw new Error(failure);
      }
      if (session.status !== 'attaching' || !record.owned) return;
      session.status = 'recording';
      session.startedAt = Date.now();
      arm(record);
      await persist();
    })();
    try {
      await record.initialization;
    } catch {
      if (!record.finishing) await finish(record, 'error', failure);
      throw new Error(failure);
    }
    return current;
  }

  function navigation(record: Active, route: string, spa: boolean, loader = '') {
    const { session } = record;
    if (originOf(route) !== session.origin) {
      end(record, 'detached', 'Recording ended when the tab left the authorised origin.');
      return;
    }
    if (session.status !== 'recording') return;
    if (route === record.route && (!loader || loader === record.loaderId)) return;
    record.route = route;
    if (loader) record.loaderId = loader;
    if (!spa) {
      record.documentId = undefined;
      record.network.resegment(loader, session.segment + 1, session.events);
    }
    session.segment++;
    session.url = sanitizeUrl(route);
    record.buffer.push({ payload: { kind: 'navigation', url: session.url, spa }, severity: 'info' }, Date.now());
    checkpoint();
  }

  browser.debugger.onEvent.addListener((source, method, data = {}) => {
    const record = live;
    if (!record || source.tabId !== record.session.tabId || source.sessionId) return;
    const { session } = record;
    if (method === 'Runtime.executionContextCreated') {
      const context = fields(data.context);
      const auxiliary = fields(context.auxData);
      if (context.origin === session.origin && auxiliary.isDefault === true && typeof auxiliary.frameId === 'string' &&
          typeof context.id === 'number' && record.contexts.size < 100) record.contexts.set(context.id, auxiliary.frameId);
      return;
    }
    if (method === 'Runtime.executionContextsCleared') { record.contexts.clear(); return; }
    if (method === 'Runtime.executionContextDestroyed' && typeof data.executionContextId === 'number') {
      record.contexts.delete(data.executionContextId);
      return;
    }
    if (method === 'Page.frameNavigated') {
      const frame = fields(data.frame);
      if (!frame.parentId && typeof frame.url === 'string') {
        if (typeof frame.id === 'string') record.frameId = frame.id;
        navigation(record, frame.url, false, typeof frame.loaderId === 'string' ? frame.loaderId : '');
      }
      return;
    }
    if (session.status !== 'recording') return;
    if (method === 'Page.navigatedWithinDocument' && data.frameId === record.frameId && typeof data.url === 'string') {
      navigation(record, data.url, true);
      return;
    }
    if (method === 'Page.domContentEventFired') { arm(record); return; }
    const now = Date.now();
    if (method.startsWith('Network.')) {
      if (method === 'Network.requestWillBeSent') {
        if (record.frameId && data.frameId !== record.frameId) return;
        const documentUrl = typeof data.documentURL === 'string' ? data.documentURL : undefined;
        if (documentUrl && originOf(documentUrl) !== session.origin) return;
        const requestUrl = fields(data.request).url;
        if (data.type === 'Document' && typeof requestUrl === 'string' && originOf(requestUrl) !== session.origin) return;
      }
      if (!['Network.requestWillBeSent', 'Network.responseReceived', 'Network.dataReceived',
        'Network.loadingFinished', 'Network.loadingFailed'].includes(method)) return;
      record.network.handle(method, data, now, session.segment);
      checkpoint();
      return;
    }
    if (!['Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded'].includes(method)) return;
    const allowedContext = (id: number) => {
      const frame = record.contexts.get(id);
      return frame !== undefined && (!record.frameId || frame === record.frameId);
    };
    if (method === 'Runtime.consoleAPICalled' && !allowedContext(Number(data.executionContextId))) return;
    const contextId = fields(data.exceptionDetails).executionContextId;
    if (method === 'Runtime.exceptionThrown' && typeof contextId === 'number' && !allowedContext(contextId)) return;
    const evidence = consoleEvidence(method, data, session.startedAt);
    if (evidence) { record.buffer.push(evidence, now); checkpoint(); }
  });

  browser.debugger.onDetach.addListener((source, reason) => {
    const record = live;
    if (!record || record.session.tabId !== source.tabId) return;
    record.owned = false;
    if (!record.finishing) end(record, 'detached', reason === 'target_closed' ? 'The recording tab closed.' : 'Chrome ended the debugging connection.');
  });

  browser.tabs.onUpdated.addListener((tabId, change, tab) => {
    const record = live;
    if (!record || record.session.tabId !== tabId) return;
    if (tab.pendingUrl && originOf(tab.pendingUrl) !== record.session.origin) {
      end(record, 'detached', 'Recording ended when the tab left the authorised origin.');
      return;
    }
    if (change.url && (originOf(change.url) !== record.session.origin || !record.pageEvents)) {
      navigation(record, change.url, change.status !== 'loading' && tab.status !== 'loading');
    }
    if (change.title) { record.session.title = sanitizeText(change.title, 240); checkpoint(); }
    if (change.status === 'complete') {
      if (originOf(tab.url) !== record.session.origin) end(record, 'detached', 'The recording page is no longer accessible.');
      else arm(record);
    }
  });
  function close(tabId: number) {
    if (live?.session.tabId === tabId) end(live, 'detached', 'The recording tab closed or was replaced.');
  }
  browser.tabs.onRemoved.addListener(close);
  browser.tabs.onReplaced.addListener((_added, removed) => close(removed));

  return async function handle(message: DiagnosticRequest, sender: Browser.runtime.MessageSender) {
    await ready;
    if (message.type === 'diagnostics-read') return { diagnostics: current };
    if (message.type === 'diagnostics-start') return { diagnostics: await start(message.tabId, message.windowId) };
    if (!current || current.id !== message.id) throw new Error('This diagnostics session is no longer available.');
    const record = live;
    if (message.type === 'diagnostics-interaction') {
      if (!record || record.session.status !== 'recording' || sender.tab?.id !== current.tabId ||
          sender.frameId !== 0 || sender.documentLifecycle !== 'active' || sender.origin !== current.origin ||
          (record.documentId && record.documentId !== sender.documentId)) return {};
      if (!record.documentId && sender.documentId) record.documentId = sender.documentId;
      // Both script and receiver strip page data before it can enter the buffer.
      const { action, label, identifiers } = message.interaction;
      record.buffer.push({ severity: 'info', payload: { kind: 'interaction', action,
        label: sanitizeText(label, 240), identifiers: identifiers.map((value) => sanitizeText(value, 240)) } }, Date.now());
      current.viewport = message.viewport;
      checkpoint();
      return {};
    }
    if (message.type === 'diagnostics-stop') {
      if (record) await finish(record, 'stopped');
      return { diagnostics: current };
    }
    if (message.type === 'diagnostics-clear') {
      if (record) throw new Error('Stop diagnostics before clearing the session.');
      current = null;
      await persist();
      return { diagnostics: null };
    }
    await activeTab(message.tabId, message.windowId);
    if (message.type === 'diagnostics-snapshot') {
      record?.buffer.trim(Date.now());
      await persist();
      return { diagnostics: current };
    }
    if (message.tabId !== current.tabId) throw new Error('Switch to the original tab to preview a response.');
    const event = current.events.find((item) => item.seq === message.seq);
    const preview = record?.network.getPreview(message.seq);
    if (!record || record.session.status !== 'recording' || event?.payload.kind !== 'network' ||
        !event.payload.previewable || !preview) throw new Error('This response preview is no longer available.');
    const response = await send(record, 'Network.getResponseBody', { requestId: preview.requestId }).catch(() => null);
    if (record !== live || record.session.status !== 'recording' || record.network.getPreview(message.seq) !== preview) {
      throw new Error('The response changed or diagnostics stopped.');
    }
    const excerpt = safeExcerpt(response, preview.mime);
    if (!excerpt) throw new Error('Chrome did not provide a usable bounded text or JSON response.');
    return { excerpt };
  };
}
