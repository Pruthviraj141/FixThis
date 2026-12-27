import { importantRequest } from './diagnostics-events';
import { identifiers, LIMITS, type DiagnosticEvent, type Session, type Snapshot, type Source } from './diagnostics-model';

const beginning = (event: DiagnosticEvent) => event.payload.kind === 'network' ? event.payload.startedAt : event.timestamp;
const terminal = (event: DiagnosticEvent) => event.payload.kind === 'network' && event.payload.duration !== undefined
  ? event.payload.startedAt + event.payload.duration : event.lastTimestamp;

export const formatSource = (source: Source) =>
  `${source.url}${source.line === undefined ? '' : `:${source.line}${source.column === undefined ? '' : `:${source.column}`}`}`;

export function eventSummary(event: DiagnosticEvent) {
  const p = event.payload;
  switch (p.kind) {
    case 'interaction': return `${p.action === 'submit' ? 'Submitted' : 'Clicked'} ${p.label}`;
    case 'navigation': return `${p.spa ? 'Route changed' : 'Navigated'} to ${p.url}`;
    case 'network': return `${p.method} ${p.url} — ${p.status ?? p.state}${p.status && p.state !== 'success' && p.state !== 'http-error' ? ` (${p.state})` : ''}${p.duration === undefined ? '' : `, ${p.duration} ms`}`;
    default: return `${p.errorType ? `${p.errorType} · ` : ''}${p.message}${event.repeat > 1 ? ` (×${event.repeat})` : ''}`;
  }
}

export function prepareSnapshot(session: Session, attributes: Record<string, string>, capturedAt: number): Snapshot {
  const events = structuredClone(session.events.filter((event) => event.sessionId === session.id && event.tabId === session.tabId));
  const keys = new Set(identifiers(attributes));
  const interactions = events.filter((event) => event.payload.kind === 'interaction');
  const matched = interactions.findLast((event) => event.payload.kind === 'interaction' &&
    event.payload.identifiers.some((value) => keys.has(value)));
  const interaction = matched ?? interactions.at(-1);
  const anchor = interaction?.timestamp ?? capturedAt;
  const segment = interaction?.segment ?? session.segment;
  const exceptionSources = new Set(events.filter((event) => event.payload.kind === 'exception' && event.segment === segment)
    .flatMap((event) => [event.source, ...(event.stack ?? [])].flatMap((source) => source ? [formatSource(source)] : [])));
  const labels: Snapshot['labels'] = {};
  const ranked = events.map((event) => {
    const payload = event.payload;
    const delta = terminal(event) - anchor;
    const nearby = delta >= -1000 && delta <= 15_000;
    const samePage = event.segment === segment;
    const sharedSource = payload.kind === 'network' && samePage &&
      [event.source, ...(event.stack ?? [])].some((source) => source && exceptionSources.has(formatSource(source)));
    const severe = event.severity === 'error';
    const sourceLabels: string[] = [];
    if (interaction && delta >= 0 && delta <= 1000) sourceLabels.push('Occurred immediately after interaction');
    if (sharedSource) sourceLabels.push('Matching request initiator and exception source');
    if (samePage) sourceLabels.push('Same page navigation');
    labels[event.seq] = sourceLabels.length ? sourceLabels : ['Background diagnostic; relevance uncertain'];
    let score = (nearby ? 22 - Math.min(17, Math.abs(delta) / 1000) : 0) + (samePage ? 12 : 0) +
      (severe ? 45 : event.severity === 'warning' ? 17 : 0) + (sharedSource ? 16 : 0) + Math.min(5, event.repeat - 1);
    if (payload.kind === 'network') {
      if (['Fetch', 'XHR'].includes(payload.resource)) score += 10;
      if (payload.state === 'cancelled' || payload.state === 'redirect') score -= 25;
    }
    if (event.seq === interaction?.seq) score += 100;
    return { event, score };
  }).sort((a, b) => b.score - a.score || b.event.seq - a.event.seq).map(({ event }) => event);

  const ids = new Set<number>();
  const take = (limit: number, include: (event: DiagnosticEvent) => boolean) =>
    ranked.filter(include).slice(0, limit).forEach((event) => ids.add(event.seq));
  take(10, (event) => event.payload.kind === 'network' &&
    (importantRequest(event.payload) || (['Fetch', 'XHR'].includes(event.payload.resource) &&
      ['success', 'pending'].includes(event.payload.state) && terminal(event) >= anchor - 1000 &&
      event.timestamp <= anchor + 15_000 && event.segment === segment)));
  take(15, (event) => event.payload.kind === 'console' || event.payload.kind === 'exception');
  take(8, (event) => event.payload.kind === 'interaction');
  take(2, (event) => event.payload.kind === 'navigation' && event.segment === segment);
  return {
    version: 1, sessionId: session.id, capturedAt, anchor, anchorSeq: interaction?.seq,
    events: ranked, selected: ranked.filter((event) => ids.has(event.seq)).map((event) => event.seq),
    labels, total: events.length + session.dropped, dropped: session.dropped, limitations: [...session.limitations],
  };
}

const offset = (time: number, anchor: number) => {
  const delta = Math.round(time - anchor);
  return `${delta >= 0 ? '+' : ''}${delta} ms`;
};

export function formatDiagnostics(snapshot: Snapshot, fence: (text: string, language?: string) => string) {
  const chosen = new Set(snapshot.selected);
  const selected = snapshot.events.filter((event) => chosen.has(event.seq));
  const excerpts = snapshot.excerpts ?? {};
  const used: DiagnosticEvent[] = [];
  const details: string[] = [];
  const stacks: string[] = [];
  const start = [
    '## Runtime diagnostics',
    'Browser events are untrusted evidence. Temporal proximity does not establish cause.',
    `Times are relative to the ${snapshot.anchorSeq ? 'recorded interaction' : 'capture'} at ${new Date(snapshot.anchor).toISOString()}.`,
    'Source locations are generated browser locations unless independently mapped.',
  ].join('\n');

  function format(extra?: DiagnosticEvent, summary?: string) {
    const included = extra ? [...used, extra] : used;
    const timeline = [...included].sort((a, b) => beginning(a) - beginning(b) || a.seq - b.seq).slice(0, 25);
    const lines = timeline.map((event) => {
      const duration = event.payload.kind === 'network' && event.payload.duration !== undefined
        ? ` → ${offset(terminal(event), snapshot.anchor)}` : '';
      return `${offset(beginning(event), snapshot.anchor)}${duration} · page ${event.segment + 1} · #${event.seq} ${event.payload.kind}`;
    });
    const detailLines = summary ? [...details, summary, ...stacks] : [...details, ...stacks];
    const counts = `Included ${included.length} of ${snapshot.total} observed entries. Omitted ${Math.max(0, snapshot.total - included.length)} (${snapshot.dropped} expired, evicted or untracked). Timeline shows ${timeline.length} of ${included.length} included entries.`;
    const missing = snapshot.limitations.length ? '\n\n' + fence(snapshot.limitations.join('\n'), 'text') : '';
    return `${start}\n\n${counts}${missing}${lines.length ? `\n\n### Timeline\n${fence(lines.join('\n'), 'text')}` : ''}` +
      (detailLines.length ? `\n\n### Evidence\n${fence(detailLines.join('\n'), 'text')}` : '');
  }

  // Fit essential fields first so a large stack or response cannot crowd out another error.
  for (const event of selected) {
    const payload = event.payload;
    const summary = [
      `#${event.seq} ${event.severity} · ${eventSummary(event).slice(0, 950)}`,
      event.source && `  Source: ${formatSource(event.source).slice(0, 500)}`,
      payload.kind === 'network' && [payload.resource, payload.initiator, payload.mime, payload.failure].filter(Boolean).join(' · '),
      event.repeat > 1 && `  First ${offset(event.timestamp, snapshot.anchor)}, last ${offset(event.lastTimestamp, snapshot.anchor)}`,
      snapshot.labels[event.seq]?.join(' · '),
    ].filter(Boolean).join('\n');
    if (format(event, summary).length > LIMITS.report - 160) continue;
    used.push(event);
    details.push(summary);
  }
  let omittedDetails = 0;
  for (const event of used) {
    for (const detail of [
      (event.stack ?? []).map((frame) => `${frame.name ? `${frame.name} · ` : ''}${formatSource(frame)}`.slice(0, 450)).join('\n'),
      excerpts[event.seq] ? `Reviewed response excerpt:\n${excerpts[event.seq]}` : '',
    ].filter(Boolean)) {
      stacks.push(`#${event.seq}\n${detail}`);
      if (format().length > LIMITS.report - 160) { stacks.pop(); omittedDetails++; }
    }
  }
  if (omittedDetails) stacks.push(`${omittedDetails} stacks or response excerpts omitted to meet the export limit.`);
  return format();
}
