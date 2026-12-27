import { browser, type Browser } from 'wxt/browser';
import { useEffect, useState } from 'react';
import { eventSummary, formatSource } from '../../utils/diagnostics-context';
import { diagnosticsKey, sessionSchema, type Session, type Snapshot } from '../../utils/diagnostics-model';
import { responseSchema, type Request } from '../../utils/schema';

export async function request(message: Request) {
  const response = responseSchema.parse(await browser.runtime.sendMessage(message));
  if (!response.ok) throw new Error(response.error);
  return response;
}

export function useDiagnostics() {
  const [session, setSession] = useState<Session | null>(null);
  useEffect(() => {
    let current = true;
    let changed = false;
    const update = (changes: Record<string, Browser.storage.StorageChange>, area: string) => {
      if (area !== 'session' || !(diagnosticsKey in changes)) return;
      changed = true;
      setSession(sessionSchema.safeParse(changes[diagnosticsKey]?.newValue).data ?? null);
    };
    browser.storage.onChanged.addListener(update);
    void request({ type: 'diagnostics-read' }).then((result) => {
      if (current && !changed) setSession(result.diagnostics ?? null);
    }).catch(() => {});
    return () => {
      current = false;
      browser.storage.onChanged.removeListener(update);
    };
  }, []);
  return session;
}

export type View = 'Inspect' | 'Console' | 'Network' | 'Timeline';
const views: View[] = ['Inspect', 'Console', 'Network', 'Timeline'];

export function DiagnosticsToolbar({ session, tabId, windowId, busy, blocked, view, setView, run, clear }: {
  session: Session | null; tabId: number; windowId: number; busy: boolean; blocked: boolean; view: View;
  setView: (view: View) => void; run: (label: string, action: () => Promise<void>) => Promise<void>; clear: () => void;
}) {
  const [elapsed, setElapsed] = useState(0);
  const recording = session?.status === 'recording';
  const active = session && ['attaching', 'recording', 'stopping'].includes(session.status);
  const retryStop = session?.status === 'error' && session.limitations.some((note) => note.startsWith('Chrome did not confirm'));
  const startedAt = session?.startedAt;
  useEffect(() => {
    if (!recording || startedAt === undefined) return;
    const tick = () => setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [recording, startedAt]);

  return <>
    <section className="section diagnostics-toolbar" aria-labelledby="diagnostics-heading">
      <div className="section-heading"><h2 id="diagnostics-heading">Diagnostics</h2>
        <span role="status" className="subtle">{session?.status ?? 'idle'}{recording && ` · ${elapsed}s`}</span>
      </div>
      {session && <p className="subtle diagnostic-tab">{session.tabId === tabId ? 'This tab' : `Original tab #${session.tabId}`} · {session.title || session.origin}</p>}
      <p className="subtle">Start before reproducing the bug. Chrome shows its debugging warning while connected.</p>
      <div className="actions">
        <button disabled={busy || blocked || Boolean(active) || retryStop} onClick={() => void run('Starting diagnostics', async () => {
          await request({ type: 'diagnostics-start', tabId, windowId });
          clear();
        })}>Start Diagnostics</button>
        <button disabled={busy || !session || (!recording && !retryStop)} onClick={() => session && void run('Stopping diagnostics', async () => {
          await request({ type: 'diagnostics-stop', id: session.id });
        })}>Stop Diagnostics</button>
        <button className="quiet" disabled={busy || !session || Boolean(active) || retryStop} onClick={() => session && void run('Clearing diagnostics', async () => {
          await request({ type: 'diagnostics-clear', id: session.id });
          clear();
        })}>Clear Diagnostics</button>
      </div>
      {session?.limitations.map((note) => <p className="subtle" key={note}>{note}</p>)}
    </section>
    <nav className="diagnostic-views" aria-label="Capture views">
      {views.map((item) => <button type="button" key={item} aria-pressed={view === item} onClick={() => setView(item)}>{item}</button>)}
    </nav>
  </>;
}

export function EvidenceView({ session, snapshot, setSnapshot, tabId, windowId, view, busy, run }: {
  session: Session | null; snapshot?: Snapshot; setSnapshot: (value: Snapshot) => void; tabId: number; windowId: number;
  view: Exclude<View, 'Inspect'>; busy: boolean; run: (label: string, action: () => Promise<void>) => Promise<void>;
}) {
  const [limit, setLimit] = useState(80);
  const [previews, setPreviews] = useState<Record<number, string>>({});
  const sessionId = session?.id;
  useEffect(() => setPreviews({}), [sessionId]);
  if (!session) return <section className="section subtle">Start diagnostics to collect browser evidence.</section>;
  const events = (snapshot?.events ?? session.events).filter(({ payload }) => view === 'Timeline' ||
    (view === 'Network' ? payload.kind === 'network' : payload.kind === 'console' || payload.kind === 'exception'));
  const chosen = new Set(snapshot?.selected);
  const ordered = [...events].sort((a, b) => view === 'Timeline' ? a.seq - b.seq : b.seq - a.seq);
  const latest = view === 'Timeline' ? ordered.slice(-limit) : ordered.slice(0, limit);
  const visibleIds = new Set(latest.map(({ seq }) => seq));
  const visible = ordered.filter(({ seq }) => visibleIds.has(seq) || chosen.has(seq));
  return <section className="section">
    <div className="section-heading"><h2>{view}</h2>
      <span className="subtle">{snapshot ? 'Captured context' : 'Recent events'}</span></div>
    {!events.length && <p className="subtle">No {view.toLowerCase()} events captured yet.</p>}
    {events.length > visible.length && <p className="subtle">Showing {visible.length} of {events.length} events.</p>}
    {visible.map((event) => {
      const p = event.payload;
      const excerpt = previews[event.seq];
      const liveEvent = session.events.find((item) => item.seq === event.seq);
      const previewable = liveEvent?.payload.kind === 'network' && liveEvent.payload.previewable;
      return <details className="evidence-row" key={event.seq}>
        <summary>
          <span className="severity" data-severity={event.severity}>{event.severity}</span>{' '}
          <span>{eventSummary(event)}</span>
        </summary>
        <div className="evidence-details">
          <p className="subtle">#{event.seq} · {new Date(event.timestamp).toLocaleTimeString()} · Page {event.segment + 1}</p>
          {snapshot?.labels[event.seq]?.map((label) => <p className="subtle" key={label}>{label}</p>)}
          {event.source && <p className="subtle">{formatSource(event.source)}</p>}
          {Boolean(event.stack?.length) && <pre>{event.stack?.map((frame) =>
            `${frame.name ? frame.name + ' · ' : ''}${formatSource(frame)}`).join('\n')}</pre>}
          {p.kind === 'network' && <>
            <p className="subtle">{[p.resource, p.initiator, p.mime, p.state, p.failure].filter(Boolean).join(' · ')}</p>
            {previewable && tabId === session.tabId && session.status === 'recording' && !excerpt && <button disabled={busy} onClick={() => void run('Retrieving response excerpt', async () => {
              const result = await request({ type: 'diagnostics-preview', id: session.id, tabId, windowId, seq: event.seq });
              if (result.excerpt) setPreviews((previous) => ({ ...previous, [event.seq]: result.excerpt! }));
            })}>Preview Error Response</button>}
            {(excerpt || snapshot?.excerpts?.[event.seq]) && <pre>{excerpt || snapshot?.excerpts?.[event.seq]}</pre>}
          </>}
          {snapshot && <>
            <label className="evidence-option"><input type="checkbox" checked={chosen.has(event.seq)}
              onChange={(e) => setSnapshot({ ...snapshot, selected: e.target.checked
                ? [...snapshot.selected, event.seq] : snapshot.selected.filter((seq) => seq !== event.seq) })} />Include event in report</label>
            {excerpt && <label className="evidence-option"><input type="checkbox" checked={Boolean(snapshot.excerpts?.[event.seq])}
              onChange={(e) => {
                const excerpts = { ...snapshot.excerpts };
                if (e.target.checked) excerpts[event.seq] = excerpt;
                else delete excerpts[event.seq];
                setSnapshot({ ...snapshot, excerpts });
              }} />Include reviewed response excerpt</label>}
          </>}
        </div>
      </details>;
    })}
    {visible.length < events.length && <button onClick={() => setLimit(limit + 80)}>Show More Events</button>}
  </section>;
}
