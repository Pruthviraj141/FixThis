import { beforeEach, expect, it, vi } from 'vitest';
import { diagnosticsKey } from './diagnostics-model';
import { diagnosticsController } from './diagnostics-controller';

const api = vi.hoisted(() => {
  const listener = () => ({ addListener: vi.fn() });
  return {
    storage: { session: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } },
    tabs: { get: vi.fn(), sendMessage: vi.fn(), onUpdated: listener(), onRemoved: listener(), onReplaced: listener() },
    debugger: { attach: vi.fn(), detach: vi.fn(), sendCommand: vi.fn(), getTargets: vi.fn(),
      onEvent: listener(), onDetach: listener() },
  };
});
vi.mock('wxt/browser', () => ({ browser: api }));

const sender = {};
const tab = { id: 1, windowId: 1, url: 'https://example.test/', title: 'Fixture', index: 0, active: true,
  highlighted: true, pinned: false, incognito: false, selected: true, discarded: false, autoDiscardable: true,
  groupId: -1, frozen: false, lastAccessed: 0 };
const start = { type: 'diagnostics-start', tabId: 1, windowId: 1 } as const;

beforeEach(() => {
  vi.resetAllMocks();
  api.storage.session.get.mockResolvedValue({});
  api.tabs.get.mockResolvedValue(tab);
  api.tabs.sendMessage.mockResolvedValue({ width: 800, height: 600, devicePixelRatio: 1 });
  api.debugger.sendCommand.mockImplementation(async (_target, method) =>
    method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'root', url: tab.url } } } : {});
});

function controller() {
  return diagnosticsController(async () => tab, async () => ({ documentId: 'doc-1' }));
}

it('detaches a partial attachment when critical initialisation fails', async () => {
  api.debugger.sendCommand.mockRejectedValueOnce(new Error('Network unavailable'));
  const handle = controller();
  await expect(handle(start, sender)).rejects.toThrow('required runtime or network');
  expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
  expect((await handle({ type: 'diagnostics-read' }, sender)).diagnostics?.status).toBe('error');
});

it('keeps a single attachment and saves stopped data on cross-origin navigation', async () => {
  const handle = controller();
  const result = await handle(start, sender);
  expect(result.diagnostics?.status).toBe('recording');
  await expect(handle(start, sender)).rejects.toThrow('Stop the current diagnostics session');
  const [onEvent] = api.debugger.onEvent.addListener.mock.calls[0]!;
  onEvent({ tabId: 1 }, 'Runtime.executionContextCreated', {
    context: { origin: 'https://example.test', id: 7, auxData: { frameId: 'root', isDefault: true } },
  });
  onEvent({ tabId: 1 }, 'Runtime.consoleAPICalled', {
    type: 'error', executionContextId: 7, args: [{ type: 'string', value: 'Fixture error' }],
  });
  onEvent({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'root', url: 'https://other.test/' } });
  await handle({ type: 'diagnostics-stop', id: result.diagnostics!.id }, sender);
  expect(api.debugger.attach).toHaveBeenCalledTimes(1);
  expect(api.debugger.detach).toHaveBeenCalledTimes(1);
  expect(api.storage.session.set).toHaveBeenLastCalledWith({ [diagnosticsKey]: expect.objectContaining({
    status: 'detached', events: [expect.objectContaining({ payload: { kind: 'console', message: 'Fixture error' } })],
  }) });
});

it('marks an interrupted service worker session detached without reattaching', async () => {
  api.storage.session.get.mockResolvedValue({ [diagnosticsKey]: {
    version: 1, id: '0462ba64-9dc8-4611-b19b-4a611d9cf860', tabId: 1, origin: 'https://example.test',
    url: tab.url, title: '', segment: 0, startedAt: 100, status: 'recording', limitations: [], events: [], dropped: 0,
  } });
  const result = await controller()({ type: 'diagnostics-read' }, sender);
  expect(result.diagnostics?.status).toBe('detached');
  expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
  expect(api.debugger.attach).not.toHaveBeenCalled();
});
