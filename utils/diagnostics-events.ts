import { LIMITS, type DiagnosticEvent, type Evidence, type NetworkPayload, type Session, type Source } from './diagnostics-model';
import { sanitizeText, sanitizeUrl } from './sanitize';

export type Fields = Record<string, unknown>;
export const fields = (value: unknown): Fields => value && typeof value === 'object' ? value as Fields : {};
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const string = (value: unknown) => typeof value === 'string' ? value : '';
export function diagnosticText(value: unknown, size = 240) {
  return sanitizeText(string(value).slice(0, 16_384)
    .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:[^\r\n]*/gi, '[redacted]')
    .replace(/(^|[\s(])((?:\.{1,2})?\/[^\s?#"'<>]+)\?[^\s"'<>]+/g, '$1$2'), size);
}
const text = diagnosticText;
const url = (value: unknown) => sanitizeUrl(string(value).slice(0, 8192));
const line = (value: unknown) => {
  const position = number(value);
  return position !== undefined && Number.isSafeInteger(position) && position >= 0 ? position + 1 : undefined;
};

function source(data: Fields): Source | undefined {
  const address = url(data.url);
  if (!address) return undefined;
  return { url: address, line: line(data.lineNumber), column: line(data.columnNumber), name: text(data.functionName) || undefined };
}

function stack(trace: unknown) {
  const frames = fields(trace).callFrames;
  return Array.isArray(frames) ? frames.slice(0, LIMITS.frames)
    .map((frame) => source(fields(frame))).filter((frame): frame is Source => Boolean(frame)) : [];
}

function primitive(argument: unknown) {
  const arg = fields(argument);
  if (['string', 'boolean', 'number', 'bigint', 'undefined'].includes(string(arg.type))) {
    if (typeof arg.value === 'string') return arg.value.slice(0, 4096);
    if (typeof arg.value === 'number' || typeof arg.value === 'boolean') return String(arg.value);
    return text(arg.unserializableValue) || string(arg.type);
  }
  if (arg.subtype === 'null') return 'null';
  if (arg.subtype === 'error') return string(arg.description).split('\n', 1)[0]?.slice(0, 4096) || 'Error';
  return `[${text(arg.className, 60) || 'object'}]`;
}

type Observation = Evidence & { channel?: 'runtime' | 'log'; };
export function consoleEvidence(method: string, data: Fields, startedAt: number): Observation | undefined {
  const entry = fields(data.entry);
  const details = fields(data.exceptionDetails);
  const timestamp = number(method === 'Log.entryAdded' ? entry.timestamp : data.timestamp);
  if (timestamp !== undefined && timestamp < startedAt - 250) return;
  if (method === 'Runtime.exceptionThrown') {
    const error = fields(details.exception);
    const frames = stack(details.stackTrace);
    const first = string(error.description).split('\n', 1)[0];
    const message = text(first || error.value || details.text, 700) || 'Unhandled exception';
    return {
      payload: { kind: 'exception', message, errorType: text(error.className || details.text) || undefined },
      severity: 'error', channel: 'runtime', nativeTimestamp: timestamp, source: source(details) ?? frames[0], stack: frames,
    };
  }
  const fromLog = method === 'Log.entryAdded';
  if (fromLog && ['network', 'worker'].includes(string(entry.source))) return;
  const level = fromLog ? entry.level : data.type;
  if (level !== 'error' && level !== 'warning' && level !== 'assert' && level !== 'warn') return;
  const frames = stack(fromLog ? entry.stackTrace : data.stackTrace);
  const args = Array.isArray(data.args) ? data.args.slice(0, 8).map(primitive).join(' ') : '';
  const message = text(fromLog ? entry.text : args, 700) || (level === 'assert' ? 'Assertion failed' : 'Console message');
  return {
    payload: { kind: 'console', message }, severity: level === 'error' || level === 'assert' ? 'error' : 'warning',
    channel: fromLog ? 'log' : 'runtime', nativeTimestamp: timestamp, source: frames[0] ?? source(entry), stack: frames,
  };
}

export function safeExcerpt(body: unknown, mime: string) {
  const data = fields(body);
  if (data.base64Encoded !== false || typeof data.body !== 'string' ||
      data.body.length > LIMITS.previewBytes || new TextEncoder().encode(data.body).byteLength > LIMITS.previewBytes) return '';
  if (!/json/i.test(mime)) return text(data.body, LIMITS.previewChars);
  try {
    const json = fields(JSON.parse(data.body));
    const nested = fields(json.error);
    return ['error', 'message', 'code', 'detail', 'title'].flatMap((key) => {
      const value = json[key] ?? nested[key];
      const summary = typeof value === 'number' ? String(value) : text(value, 110);
      return summary ? [`${key}: ${summary}`] : [];
    }).join('\n').slice(0, LIMITS.previewChars);
  } catch {
    return '';
  }
}

type Pending = {
  seq: number; loader: string; segment: number; start: number; payload: NetworkPayload; source?: Source;
  received: number; hasData: boolean;
};
export type Preview = { requestId: string; mime: string };
const resourceWeight = (resource: string) => resource === 'XHR' || resource === 'Fetch';
export const importantRequest = (payload: NetworkPayload) => ['http-error', 'transport', 'cors', 'blocked'].includes(payload.state);
const canPreview = (mime: string) => /^(?:text\/plain|application\/(?:[\w.-]+\+)?json)(?:\s*;|$)/i.test(mime);

export class RequestTracker {
  private pending = new Map<string, Pending>();
  private previews = new Map<number, Preview>();
  constructor(
    private emit: (evidence: Evidence, now: number, segment?: number) => number,
    private replace: (seq: number, evidence: Evidence, now?: number) => boolean,
    private dropped: () => void,
  ) {}

  getPreview(seq: number) { return this.previews.get(seq); }

  resegment(loader: string, segment: number, events: DiagnosticEvent[]) {
    for (const pending of this.pending.values()) {
      if (pending.loader !== loader) continue;
      pending.segment = segment;
      const event = events.find((item) => item.seq === pending.seq);
      if (event) event.segment = segment;
    }
  }

  handle(method: string, data: Fields, now: number, segment = 0) {
    const id = string(data.requestId);
    if (!id || id.length > 160) return;
    for (const [key, request] of this.pending) {
      if (request.payload.startedAt >= now - LIMITS.age) continue;
      this.pending.delete(key);
      this.dropped();
    }
    const pending = this.pending.get(id);
    if (method === 'Network.requestWillBeSent') {
      for (const [seq, preview] of this.previews) if (preview.requestId === id) this.previews.delete(seq);
      const redirect = fields(data.redirectResponse);
      if (pending && data.redirectResponse) {
        this.finish(pending, now, 'redirect', number(data.timestamp), number(redirect.status));
      }
      this.pending.delete(id);
      const request = fields(data.request);
      const started = number(data.timestamp);
      const address = url(request.url);
      if (!address || started === undefined) return;
      if (this.pending.size >= LIMITS.pending) {
        const oldest = this.pending.keys().next().value;
        if (oldest !== undefined) this.pending.delete(oldest);
        this.dropped();
      }
      const initiator = fields(data.initiator);
      const payload: NetworkPayload = {
        kind: 'network', url: address, method: text(request.method, 24) || 'GET',
        resource: text(data.type) || 'Other', initiator: text(initiator.type) || undefined,
        startedAt: now, state: 'pending',
      };
      const frames = stack(initiator.stack);
      const reference = frames[0] ?? source(initiator);
      const seq = this.emit({ payload, severity: 'info', source: reference, stack: frames,
        nativeTimestamp: number(data.wallTime) !== undefined ? number(data.wallTime)! * 1000 : undefined }, now, segment);
      this.pending.set(id, { seq, segment, source: reference, loader: string(data.loaderId), start: started, payload, received: 0, hasData: false });
      return;
    }
    if (!pending) return;
    if (method === 'Network.responseReceived') {
      const response = fields(data.response);
      const status = number(response.status);
      pending.payload = { ...pending.payload, status, mime: text(response.mimeType) || undefined,
        resource: text(data.type) || pending.payload.resource };
      this.replace(pending.seq, { payload: pending.payload, severity: status !== undefined && status >= 400 ? 'error' : 'info' });
    } else if (method === 'Network.dataReceived') {
      const size = number(data.dataLength);
      if (size !== undefined && size >= 0) {
        pending.received = Math.min(LIMITS.previewBytes + 1, pending.received + size);
        pending.hasData = true;
      }
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      const status = pending.payload.status;
      const failure = text(data.errorText);
      const cors = text(fields(data.corsErrorStatus).corsError);
      const blocked = text(data.blockedReason);
      const state = method === 'Network.loadingFinished' ? (status !== undefined && status >= 400 ? 'http-error' : 'success')
        : cors ? 'cors' : blocked ? 'blocked' : data.canceled === true || /ERR_ABORTED\b/.test(failure) ? 'cancelled' : 'transport';
      const mime = pending.payload.mime ?? '';
      const previewable = state === 'http-error' && pending.hasData && pending.received > 0 &&
        pending.received <= LIMITS.previewBytes && canPreview(mime);
      if (previewable) {
        if (this.previews.size >= LIMITS.pending) {
          const oldest = this.previews.keys().next().value;
          if (oldest !== undefined) this.previews.delete(oldest);
        }
      }
      const seq = this.finish(pending, now, state, number(data.timestamp), status, [cors || blocked, failure].filter(Boolean).join(' · ').slice(0, 240), previewable);
      if (previewable) this.previews.set(seq, { requestId: id, mime });
      this.pending.delete(id);
    }
  }

  private finish(request: Pending, now: number, state: NetworkPayload['state'], end?: number, status?: number, failure?: string, previewable?: boolean) {
    const payload: NetworkPayload = { ...request.payload, state, status, failure: failure || undefined,
      duration: end !== undefined && end >= request.start ? Math.round((end - request.start) * 1000) : undefined,
      previewable: previewable || undefined };
    const severity = importantRequest(payload) ? 'error' : 'info';
    if (this.replace(request.seq, { payload, severity }, now)) return request.seq;
    if (severity === 'error') {
      return this.emit({ payload, severity, source: request.source }, now, request.segment);
    }
    return request.seq;
  }
}

function priority(event: DiagnosticEvent) {
  if (event.severity === 'error') return 4;
  if (event.payload.kind === 'interaction' || event.payload.kind === 'navigation') return 3;
  if (event.severity === 'warning' || (event.payload.kind === 'network' && resourceWeight(event.payload.resource))) return 2;
  return 1;
}

export class EventBuffer {
  private bytes = 0;
  private sizes = new Map<DiagnosticEvent, number>();
  private channels = new Map<DiagnosticEvent, Observation['channel']>();
  private next = 0;
  constructor(private session: Session) {}

  trim(now: number) {
    for (let i = this.session.events.length - 1; i >= 0; i--) {
      if (this.session.events[i]!.lastTimestamp < now - LIMITS.age) this.remove(i);
    }
  }

  push({ channel, ...evidence }: Observation, now: number, segment = this.session.segment) {
    const { events, id, tabId } = this.session;
    this.trim(now);
    const payload = evidence.payload;
    if (payload.kind === 'console' || payload.kind === 'exception') {
      const existing = events.findLast((event) => event.segment === segment && event.severity === evidence.severity &&
        (event.payload.kind === 'console' || event.payload.kind === 'exception') &&
        event.payload.message === payload.message && event.source?.url === evidence.source?.url &&
        event.source?.line === evidence.source?.line &&
        (event.source?.column === evidence.source?.column || !event.source?.column || !evidence.source?.column));
      if (existing) {
        // Runtime and Log can report the same occurrence. Prefer the richer runtime record.
        const previous = this.channels.get(existing);
        const sameOccurrence = channel && previous && channel !== previous && now - existing.lastTimestamp <= 100 &&
          (evidence.nativeTimestamp === undefined || existing.nativeTimestamp === undefined ||
            Math.abs(evidence.nativeTimestamp - existing.nativeTimestamp) <= 100);
        // Keep the primary channel for matching mirrored events without swallowing rapid calls on that channel.
        if (!sameOccurrence || channel === 'runtime') this.channels.set(existing, channel);
        existing.lastTimestamp = now;
        if (!sameOccurrence) existing.repeat++;
        if (payload.kind === 'exception' || evidence.stack?.length && !existing.stack?.length) Object.assign(existing, evidence);
        this.measure(existing);
        this.bound();
        return existing.seq;
      }
    }
    const event: DiagnosticEvent = {
      ...evidence, version: 1, sessionId: id, tabId, seq: ++this.next, segment,
      timestamp: now, lastTimestamp: now, repeat: 1,
    };
    events.push(event);
    this.channels.set(event, channel);
    this.measure(event);
    this.bound();
    return event.seq;
  }

  replace(seq: number, evidence: Evidence, now?: number) {
    const event = this.session.events.find((item) => item.seq === seq);
    if (!event) return false;
    Object.assign(event, evidence);
    if (now !== undefined) event.lastTimestamp = now;
    this.measure(event);
    this.bound();
    return true;
  }

  private measure(event: DiagnosticEvent) {
    this.bytes -= this.sizes.get(event) ?? 0;
    const size = new TextEncoder().encode(JSON.stringify(event)).length + 1;
    this.bytes += size;
    this.sizes.set(event, size);
  }

  private remove(index: number) {
    const [event] = this.session.events.splice(index, 1);
    if (!event) return;
    this.bytes -= this.sizes.get(event) ?? 0;
    this.sizes.delete(event);
    this.channels.delete(event);
    this.session.dropped++;
  }

  private bound() {
    const { events } = this.session;
    while (events.length > LIMITS.events || this.bytes > LIMITS.bytes) {
      let index = 0;
      for (let i = 1; i < events.length; i++) if (priority(events[i]!) < priority(events[index]!)) index = i;
      this.remove(index);
    }
  }
}
