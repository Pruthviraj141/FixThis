import { browser, type Browser } from 'wxt/browser';
import {
  captureSchema, geometrySchema, pickerStateSchema, requestSchema,
  type Capture, type Request, type Response,
} from '../utils/schema';
import type { DiagnosticRequest } from '../utils/diagnostics-model';
import { diagnosticsController } from '../utils/diagnostics-controller';
import { registerCloudClient } from '../utils/cloud-client';
import { cropScreenshot } from '../utils/screenshot';

const isDiagnostic = (message: Request): message is DiagnosticRequest => message.type.startsWith('diagnostics-');

const prefix = 'fixthis:capture:';
const key = (tabId: number) => prefix + tabId;
const timestamp = (value: unknown) => value && typeof value === 'object' &&
  'savedAt' in value && typeof value.savedAt === 'number' ? value.savedAt : 0;

export default defineBackground(() => {
  registerCloudClient();
  let storeQueue: Promise<unknown> = Promise.resolve();
  let screenshotInProgress = false;
  let activation = 0;

  function update<T>(operation: () => Promise<T>) {
    const result = storeQueue.then(operation);
    storeQueue = result.catch(() => {});
    return result;
  }

  async function read(tabId: number) {
    const data = await browser.storage.session.get(key(tabId));
    return captureSchema.safeParse(data[key(tabId)]).data ?? null;
  }

  async function save(tabId: number, capture: Capture) {
    const all = await browser.storage.session.get(null);
    const others = Object.entries(all)
      .filter(([name]) => name.startsWith(prefix) && name !== key(tabId))
      .sort(([, first], [, second]) => timestamp(second) - timestamp(first));
    const expired = others.slice(5).map(([name]) => name);
    if (expired.length) await browser.storage.session.remove(expired);
    await browser.storage.session.set({ [key(tabId)]: captureSchema.parse(capture) });
  }

  function refresh(tabId: number) {
    void browser.runtime.sendMessage({ type: 'panel-refresh', tabId }).catch(() => {});
  }

  async function active(tabId: number, windowId: number) {
    const [tab] = await browser.tabs.query({ active: true, windowId });
    if (tab?.id !== tabId) throw new Error('The active tab changed. Try again from the current tab.');
    return tab;
  }

  const injections = new Map<number, Promise<Browser.tabs.MessageSendOptions>>();
  function ensureContent(tabId: number) {
    const pending = injections.get(tabId);
    if (pending) return pending;
    const injection = (async (): Promise<Browser.tabs.MessageSendOptions> => {
      const current = await browser.tabs.sendMessage(tabId, { type: 'picking' }, { frameId: 0 }).catch(() => null);
      if (pickerStateSchema.safeParse(current).success) return { frameId: 0 };
      const [result] = await browser.scripting.executeScript({ target: { tabId }, files: ['/content-scripts/content.js'] });
      return result?.documentId ? { documentId: result.documentId } : { frameId: 0 };
    })().finally(() => injections.delete(tabId));
    injections.set(tabId, injection);
    return injection;
  }
  const handleDiagnostics = diagnosticsController(active, ensureContent);

  async function start(tabId: number, windowId: number) {
    const tab = await active(tabId, windowId);
    if (!tab.url) throw new Error('Click the FixThis toolbar icon on this tab to grant page access.');
    if (!/^https?:\/\//i.test(tab.url) || /^https:\/\/chromewebstore\.google\.com\//i.test(tab.url)) {
      throw new Error('Chrome restricts access to this page. Open a regular website and try again.');
    }
    try {
      const target = await ensureContent(tabId);
      await active(tabId, windowId);
      const result = pickerStateSchema.parse(await browser.tabs.sendMessage(tabId, { type: 'pick' }, target));
      if (!result.picking) throw new Error('Picker unavailable');
      refresh(tabId);
      return result;
    } catch {
      throw new Error('FixThis could not open the picker. Click its toolbar icon on a regular website and try again.');
    }
  }

  async function getScreenshot(tabId: number, windowId: number, id: string) {
    if (screenshotInProgress) throw new Error('A screenshot is already in progress.');
    screenshotInProgress = true;
    try {
      const capture = await read(tabId);
      if (capture?.id !== id) throw new Error('Select an element before taking a screenshot.');
      const version = activation;
      const target = { documentId: capture.documentId };
      const measure = async () => {
        const result = await browser.tabs.sendMessage(tabId, { type: 'geometry', id }, target).catch(() => null);
        const parsed = geometrySchema.safeParse(result);
        if (!parsed.success) throw new Error('The element is unavailable. Select it again and stop the picker before capturing.');
        return parsed.data;
      };
      const before = await measure();
      await active(tabId, windowId);
      if (!(await browser.windows.get(windowId)).focused || activation !== version) {
        throw new Error('Keep the selected tab and window active while capturing.');
      }
      const data = await browser.tabs.captureVisibleTab(windowId, { format: 'png' }).catch(() => {
        throw new Error('Chrome could not take a screenshot. Check page access and try again in a moment.');
      });
      await active(tabId, windowId);
      const after = await measure();
      if (activation !== version || JSON.stringify(before) !== JSON.stringify(after)) {
        throw new Error('The page moved during capture. Keep it still and try again.');
      }
      const screenshot = await cropScreenshot(data, after);
      return update(async () => {
        const current = await read(tabId);
        if (current?.id !== id) throw new Error('The selected element changed. Take another screenshot.');
        const next = { ...current, screenshot, savedAt: Date.now() };
        await save(tabId, next);
        return next;
      });
    } finally {
      screenshotInProgress = false;
    }
  }

  async function handle(message: Request, sender: Browser.runtime.MessageSender): Promise<Response> {
    if (isDiagnostic(message)) {
      return { ok: true, ...await handleDiagnostics(message, sender) };
    }
    if (message.type === 'selected' || message.type === 'picker-ended') {
      const tabId = sender.tab?.id;
      if (tabId === undefined || sender.frameId !== 0 || !sender.documentId ||
        sender.documentLifecycle !== 'active') return { ok: false, error: 'The page is no longer active.' };
      if (message.type === 'selected') {
        const tab = await active(tabId, sender.tab!.windowId);
        const documentId = sender.documentId;
        if (tab.status === 'loading') throw new Error('The page is loading. Select the element again when it finishes.');
        await update(() => save(tabId, { id: message.id, documentId, savedAt: Date.now(), context: message.context }));
      }
      refresh(tabId);
      return { ok: true };
    }

    const { tabId, windowId } = message;
    await active(tabId, windowId);
    switch (message.type) {
      case 'read': {
        const status = await browser.tabs.sendMessage(tabId, { type: 'picking' }, { frameId: 0 }).catch(() => null);
        return { ok: true, capture: await read(tabId), picking: pickerStateSchema.safeParse(status).data?.picking ?? false };
      }
      case 'start':
        return { ok: true, ...await start(tabId, windowId) };
      case 'clear':
        await browser.tabs.sendMessage(tabId, { type: 'cancel' }, { frameId: 0 }).catch(() => {});
        await update(() => browser.storage.session.remove(key(tabId)));
        return { ok: true, picking: false, capture: null };
      case 'screenshot':
        return { ok: true, capture: await getScreenshot(tabId, windowId, message.id) };
    }
  }

  browser.runtime.onMessage.addListener((raw, sender, respond: (response: Response) => void) => {
    if (sender.id !== browser.runtime.id) return;
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) return;
    const fromContent = parsed.data.type === 'selected' || parsed.data.type === 'picker-ended' || parsed.data.type === 'diagnostics-interaction';
    if (fromContent ? !sender.tab : sender.url !== browser.runtime.getURL('/sidepanel.html')) return;
    void handle(parsed.data, sender).then(respond, (error: unknown) => {
      if (sender.tab?.id !== undefined) refresh(sender.tab.id);
      respond({ ok: false, error: error instanceof Error ? error.message.slice(0, 500) : 'FixThis could not complete the action.' });
    });
    return true;
  });

  // The picker drops its listeners if its runtime connection is invalidated.
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== 'fixthis-picker' || port.sender?.frameId !== 0) return port.disconnect();
    const tabId = port.sender?.tab?.id;
    port.onDisconnect.addListener(() => { if (tabId !== undefined) refresh(tabId); });
  });

  const configure = () => { void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {}); };
  browser.runtime.onInstalled.addListener(configure);
  browser.runtime.onStartup.addListener(configure);
  browser.commands.onCommand.addListener((command, tab) => {
    if (command !== 'select-element' || tab?.id === undefined) return;
    const { id, windowId } = tab;
    void browser.sidePanel.open({ windowId }).then(() => start(id, windowId)).catch(() => refresh(id));
  });

  browser.tabs.onActivated.addListener(() => { activation++; });
  browser.windows.onFocusChanged.addListener(() => { activation++; });
  const discard = (tabId: number) => { void update(() => browser.storage.session.remove(key(tabId))).catch(() => {}); };
  browser.tabs.onRemoved.addListener(discard);
  browser.tabs.onReplaced.addListener((_added, removed) => discard(removed));
  browser.tabs.onUpdated.addListener((tabId, change) => {
    if (change.status === 'loading' || change.url) {
      if (screenshotInProgress) activation++;
      discard(tabId);
      void browser.tabs.sendMessage(tabId, { type: 'cancel' }, { frameId: 0 }).catch(() => {});
    }
  });
});
