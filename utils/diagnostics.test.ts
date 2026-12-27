import { describe, expect, it } from 'vitest';
import { prepareSnapshot } from './diagnostics-context';
import { consoleEvidence, diagnosticText, EventBuffer, RequestTracker, safeExcerpt } from './diagnostics-events';
import { LIMITS, type Session } from './diagnostics-model';
import { generateReport } from './report';

const now = 1_800_000_000_000;
const session = (): Session => ({
  version: 1, id: '0462ba64-9dc8-4611-b19b-4a611d9cf860', tabId: 1, origin: 'https://example.test',
  url: 'https://example.test/', title: 'Fixture', segment: 0, startedAt: now, status: 'recording',
  limitations: [], events: [], dropped: 0,
});

describe('diagnostics network lifecycle', () => {
  function setup() {
    const state = session();
    const buffer = new EventBuffer(state);
    const tracker = new RequestTracker(buffer.push.bind(buffer), buffer.replace.bind(buffer), () => state.dropped++);
    const start = (id: string, timestamp: number, redirectResponse?: { status: number }) =>
      tracker.handle('Network.requestWillBeSent', {
        requestId: id, timestamp, wallTime: now / 1000, type: 'Fetch', redirectResponse,
        request: { method: 'POST', url: 'https://user:secret@example.test/api?key=private', postData: 'secret' },
      }, now);
    return { state, tracker, start };
  }

  it('keeps redirect attempts separate and uses monotonic time for duration', () => {
    const { state, tracker, start } = setup();
    start('a', 15);
    start('a', 15.2, { status: 307 });
    tracker.handle('Network.responseReceived', { requestId: 'a', response: { status: 403, mimeType: 'application/json' } }, now + 300);
    tracker.handle('Network.dataReceived', { requestId: 'a', dataLength: 121 }, now + 330);
    tracker.handle('Network.loadingFinished', { requestId: 'a', timestamp: 15.35 }, now + 350);
    expect(state.events.map((event) => event.payload)).toMatchObject([
      { state: 'redirect', status: 307, duration: 200, url: 'https://example.test/api' },
      { state: 'http-error', status: 403, duration: 150, previewable: true },
    ]);
    expect(state.events[0]?.nativeTimestamp).toBe(now);
    expect(tracker.getPreview(2)).toMatchObject({ requestId: 'a' });
    expect(JSON.stringify(state)).not.toContain('postData');
    start('a', 16);
    expect(tracker.getPreview(2)).toBeUndefined();
  });

  it('distinguishes transport, blocked, CORS and cancelled failures and skips unknown-sized previews', () => {
    const { state, tracker, start } = setup();
    const classify = (id: string, failure: object) => {
      start(id, 12);
      tracker.handle('Network.loadingFailed', { requestId: id, timestamp: 12.1, ...failure }, now + 100);
    };
    classify('a', { errorText: 'net::ERR_CONNECTION_REFUSED' });
    classify('b', { blockedReason: 'csp' });
    classify('c', { blockedReason: 'other', corsErrorStatus: { corsError: 'MissingAllowOriginHeader' } });
    classify('d', { canceled: true });
    start('e', 14);
    tracker.handle('Network.responseReceived', { requestId: 'e', response: { status: 500, mimeType: 'application/json' } }, now);
    tracker.handle('Network.loadingFinished', { requestId: 'e', timestamp: 14.2, encodedDataLength: 100 }, now);
    expect(state.events.map(({ payload }) => 'state' in payload && payload.state))
      .toEqual(['transport', 'blocked', 'cors', 'cancelled', 'http-error']);
    expect(tracker.getPreview(5)).toBeUndefined();
  });

  it('evicts old pending records when the pending limit is exceeded', () => {
    const { tracker, start, state } = setup();
    for (let i = 0; i <= LIMITS.pending; i++) start(String(i), i);
    tracker.handle('Network.loadingFailed', { requestId: '0', timestamp: 130 }, now);
    expect(state.events[0]?.payload).toMatchObject({ state: 'pending' });
    expect(state.dropped).toBe(1);
  });
});

describe('diagnostics evidence', () => {
  it('redacts sensitive data and ignores ambiguous response bodies', () => {
    expect(diagnosticText('fetch /api?a=secret Cookie: sid=private; user=hidden\npassword="hi"'))
      .toBe('fetch /api [redacted] [redacted]');
    expect(safeExcerpt({ body: '{"message":"Permission denied","token":"secret","other":"private"}', base64Encoded: false },
      'application/json')).toBe('message: Permission denied');
    expect(safeExcerpt({ body: 'ZXJyb3I=', base64Encoded: true }, 'text/plain')).toBe('');
    expect(safeExcerpt({ body: 'a'.repeat(LIMITS.previewBytes + 1), base64Encoded: false }, 'text/plain')).toBe('');
  });

  it('normalises generated positions and combines mirrored Log events without hiding real repetitions', () => {
    const state = session();
    const buffer = new EventBuffer(state);
    const runtime = {
      type: 'error', timestamp: now, args: [{ type: 'string', value: 'Failed' }],
      stackTrace: { callFrames: [{ url: 'https://example.test/app.js?t=1', lineNumber: 0, columnNumber: 2 }] },
    };
    buffer.push(consoleEvidence('Runtime.consoleAPICalled', runtime, now)!, now);
    buffer.push(consoleEvidence('Log.entryAdded', {
      entry: { timestamp: now, level: 'error', text: 'Failed', url: 'https://example.test/app.js', lineNumber: 0 },
    }, now)!, now + 1);
    buffer.push(consoleEvidence('Runtime.consoleAPICalled', runtime, now)!, now + 2);
    expect(state.events).toHaveLength(1);
    expect(state.events[0]).toMatchObject({ repeat: 2, lastTimestamp: now + 2, source: {
      url: 'https://example.test/app.js', line: 1, column: 3,
    } });
  });

  it('bounds length, bytes and age, protecting errors from routine events', () => {
    const state = session();
    const buffer = new EventBuffer(state);
    const error = { severity: 'error', payload: { kind: 'exception', message: 'Essential' } } as const;
    buffer.push(error, now);
    for (let i = 0; i < 530; i++) buffer.push({ severity: 'info', payload: {
      kind: 'network', method: 'GET', resource: 'Image', state: 'success', url: 'https://example.test/' + 'a'.repeat(1600),
      startedAt: now + i,
    } }, now + i);
    expect(state.events[0]?.payload).toEqual(error.payload);
    expect(state.events.length).toBeLessThanOrEqual(LIMITS.events);
    expect(JSON.stringify(state.events).length).toBeLessThanOrEqual(LIMITS.bytes);
    buffer.trim(now + LIMITS.age + 1000);
    expect(state.events).toHaveLength(0);
    expect(state.dropped).toBe(531);
  });

  it('anchors to a matching interaction, retains older severe events and bounds an immutable export', () => {
    const state = session();
    const buffer = new EventBuffer(state);
    buffer.push({ severity: 'error', payload: { kind: 'exception', message: 'Earlier issue' } }, now);
    buffer.push({ severity: 'info', payload: { kind: 'interaction', action: 'click', label: 'Save', identifiers: ['id=save'] } }, now + 20_000);
    for (let i = 0; i < 15; i++) buffer.push({
      severity: 'error', payload: { kind: 'network', method: 'POST', resource: 'XHR', state: 'http-error',
        status: 403, url: 'https://example.test/' + i + 'z'.repeat(1200), startedAt: now + 20_100 + i },
      stack: Array.from({ length: 8 }, () => ({ url: 'https://example.test/' + 'a'.repeat(450) })),
    }, now + 20_100 + i);
    buffer.push({ severity: 'info', payload: { kind: 'interaction', action: 'click', label: 'Unrelated', identifiers: [] } }, now + 30_000);
    const snapshot = prepareSnapshot(state, { id: 'save' }, now + 30_100);
    buffer.push({ severity: 'error', payload: { kind: 'console', message: 'New issue' } }, now + 30_200);
    expect(snapshot.anchor).toBe(now + 20_000);
    expect(snapshot.selected).toContain(1);
    expect(snapshot.events).toHaveLength(18);
    const report = generateReport({ version: 2, page: { url: state.url, title: state.title },
      diagnostics: snapshot, issue: { description: 'Save failed', actual: '', expected: '' } });
    expect(report).toContain('Earlier issue');
    expect(report).toContain('Omitted');
    expect(report).not.toContain('New issue');
    expect(report.split('## Runtime diagnostics')[1]!.length).toBeLessThan(LIMITS.report);
  });
});
