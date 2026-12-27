import { browser, type Browser } from 'wxt/browser';
import { useEffect, useState } from 'react';
import { formatStyles, generateReport } from '../../utils/report';
import { sanitizeUrl } from '../../utils/sanitize';
import { responseSchema, type Capture, type Request, type Screenshot } from '../../utils/schema';

type Target = { tabId: number; windowId: number };
type Issue = { description: string; expected: string; actual: string };
const emptyIssue: Issue = { description: '', expected: '', actual: '' };

async function request(message: Request) {
  const raw: unknown = await browser.runtime.sendMessage(message);
  const response = responseSchema.parse(raw);
  if (!response.ok) throw new Error(response.error);
  return response;
}

async function png(screenshot: Screenshot) {
  const blob = await (await fetch(screenshot.url)).blob();
  if (blob.type === 'image/png') return blob;
  const image = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Screenshot conversion is unavailable.');
    context.drawImage(image, 0, 0);
    return await canvas.convertToBlob({ type: 'image/png' });
  } finally {
    image.close();
  }
}

function CapturePanel({ target, tab }: { target: Target; tab: Browser.tabs.Tab }) {
  const { tabId, windowId } = target;
  const [capture, setCapture] = useState<Capture | null>(null);
  const [picking, setPicking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [issue, setIssue] = useState(emptyIssue);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [review, setReview] = useState(false);
  const pageUrl = tab.url ? sanitizeUrl(tab.url) : '';
  const unsupported = Boolean(tab.url && (!pageUrl || pageUrl.startsWith('https://chromewebstore.google.com/')));
  const element = capture?.context.element;
  const screenshot = capture?.screenshot;
  const report = capture && issue.description.trim() ? generateReport({ version: 1, ...capture.context, issue }) : '';

  useEffect(() => {
    let sequence = 0;
    const refresh = async () => {
      const id = ++sequence;
      try {
        const result = await request({ type: 'read', tabId, windowId });
        if (sequence !== id) return;
        setCapture(result.capture ?? null);
        setPicking(result.picking ?? false);
      } catch {
        if (sequence === id) setError('Could not read this tab. Reopen FixThis from the toolbar.');
      } finally {
        if (sequence === id) setLoading(false);
      }
    };
    const onMessage = (message: unknown, sender: Browser.runtime.MessageSender) => {
      if (sender.id !== browser.runtime.id || !message || typeof message !== 'object') return;
      if ('type' in message && message.type === 'panel-refresh' && 'tabId' in message && message.tabId === tabId) void refresh();
    };
    const onStorage = (changes: Record<string, Browser.storage.StorageChange>, area: string) => {
      if (area === 'session' && `fixthis:capture:${tabId}` in changes) void refresh();
    };
    browser.runtime.onMessage.addListener(onMessage);
    browser.storage.onChanged.addListener(onStorage);
    void refresh();
    return () => {
      sequence++;
      browser.runtime.onMessage.removeListener(onMessage);
      browser.storage.onChanged.removeListener(onStorage);
    };
  }, [tabId, windowId, tab.url]);

  async function run(label: string, operation: () => Promise<void>) {
    setBusy(label);
    setNotice('');
    setError('');
    try {
      await operation();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The action could not be completed.');
    } finally {
      setBusy('');
    }
  }

  function edit(field: keyof Issue, value: string) {
    setIssue((current) => ({ ...current, [field]: value }));
    setReview(false);
  }

  return <>
    <section className="section tab-section" aria-label="Current tab">
      <div className="tab">
        <span className="dot" data-state={unsupported ? 'blocked' : pageUrl ? 'ready' : 'unknown'} />
        <div>
          <div className="tab-title">{capture?.context.page.title || (pageUrl ? new URL(pageUrl).hostname : 'Current tab')}</div>
          <div className="subtle">{unsupported ? 'Chrome restricts access to this page' : pageUrl || 'Click the toolbar icon to grant page access'}</div>
        </div>
      </div>
      <button className="primary wide" disabled={unsupported || loading || Boolean(busy) || picking}
        onClick={() => void run('Opening picker', async () => {
          const result = await request({ type: 'start', ...target });
          setPicking(Boolean(result.picking));
        })}>{picking ? 'Picker active' : 'Select Element'}</button>
      <p className="hint" role="status">
        {picking ? <>Click an element on the page. Press <kbd>Esc</kbd> to cancel.</> : busy || notice || (loading ? 'Reading the current tab…' : '')}
      </p>
      {error && <p className="error" role="alert">{error}</p>}
    </section>

    <section className="section" aria-labelledby="element-heading">
      <div className="section-heading">
        <h2 id="element-heading">Selected element</h2>
        {capture && <button className="quiet" disabled={Boolean(busy)} onClick={() => void run('Clearing capture', async () => {
          await request({ type: 'clear', ...target });
          setPicking(false);
          setCapture(null);
          setIssue(emptyIssue);
          setReview(false);
        })}>Clear Capture</button>}
      </div>
      {element ? <>
        <div className="element-preview">
          <code>{`<${element.tag}>`}{element.attributes.id && <span>{`#${element.attributes.id}`}</span>}</code>
          <span className="subtle">{element.rect.width} × {element.rect.height} px</span>
          {element.text && <p>{element.text}</p>}
        </div>
        <details><summary>Selector</summary><pre>{element.selector ?? 'No unique document selector available.'}</pre></details>
        <details><summary>Sanitised HTML</summary><pre>{element.html}</pre></details>
        <details><summary>Computed CSS</summary><pre>{formatStyles(element.styles)}</pre></details>
        {element.parent && <details><summary>Parent layout</summary><pre>{`<${element.parent.tag}>\n${formatStyles(element.parent.styles)}`}</pre></details>}
      </> : <p className="subtle">{loading ? 'Loading capture…' : 'Select an element to inspect its markup and layout.'}</p>}
    </section>

    {capture && <section className="section" aria-labelledby="screenshot-heading">
      <div className="section-heading"><h2 id="screenshot-heading">Screenshot</h2></div>
      {screenshot && <img className="screenshot" src={screenshot.url} alt={`Selected element crop, ${screenshot.width} by ${screenshot.height} pixels`} />}
      <div className="actions">
        <button disabled={picking || Boolean(busy)} onClick={() => void run('Taking screenshot', async () => {
          const result = await request({ type: 'screenshot', ...target, id: capture.id });
          setCapture(result.capture ?? null);
          setNotice('Screenshot captured.');
        })}>{screenshot ? 'Retake Screenshot' : 'Capture Screenshot'}</button>
        {screenshot && <>
          <button disabled={Boolean(busy)} onClick={() => void run('Copying screenshot', async () => {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': png(screenshot) })]);
            setNotice('Screenshot copied.');
          })}>Copy Screenshot</button>
          <a className="button" href={screenshot.url} download={`FixThis-element.${screenshot.url.startsWith('data:image/png') ? 'png' : 'jpg'}`}>Download</a>
        </>}
      </div>
    </section>}

    <section className="section issue" aria-labelledby="report-heading">
      <h2 id="report-heading">Issue report</h2>
      <label>Description <textarea value={issue.description} rows={3} maxLength={3000} placeholder="What should be fixed?"
        onChange={(event) => edit('description', event.target.value)} /></label>
      <details>
        <summary>Expected and actual behaviour <span className="subtle">(optional)</span></summary>
        <div className="optional">
          <label>Expected <textarea value={issue.expected} rows={2} maxLength={1500} onChange={(event) => edit('expected', event.target.value)} /></label>
          <label>Actual <textarea value={issue.actual} rows={2} maxLength={1500} onChange={(event) => edit('actual', event.target.value)} /></label>
        </div>
      </details>
      {report && <details open={review} onToggle={(event) => setReview(event.currentTarget.open)}>
        <summary>Preview report</summary><pre tabIndex={0}>{report}</pre>
      </details>}
      <button className="primary wide" disabled={!report || Boolean(busy)}
        onClick={() => void run('Copying report', async () => {
          await navigator.clipboard.writeText(report);
          setNotice('Markdown report copied.');
        })}>Copy Report</button>
    </section>
  </>;
}

export default function App() {
  const [tab, setTab] = useState<Browser.tabs.Tab>();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let alive = true;
    let sequence = 0;
    let windowId: number | undefined;
    const refresh = async () => {
      const id = ++sequence;
      try {
        const [current] = await browser.tabs.query({ active: true, windowId });
        if (alive && id === sequence) setTab(current);
      } finally {
        if (alive && id === sequence) setReady(true);
      }
    };
    const activate = (info: Browser.tabs.OnActivatedInfo) => {
      if (info.windowId === windowId) void refresh().catch(() => {});
    };
    const update = (_id: number, change: Browser.tabs.OnUpdatedInfo, current: Browser.tabs.Tab) => {
      if (current.active && current.windowId === windowId && (change.url || change.status || change.title)) {
        void refresh().catch(() => {});
      }
    };
    browser.tabs.onActivated.addListener(activate);
    browser.tabs.onUpdated.addListener(update);
    void browser.windows.getCurrent().then((window) => {
      windowId = window.id;
      return refresh();
    }).catch(() => { if (alive) setReady(true); });
    return () => {
      alive = false;
      browser.tabs.onActivated.removeListener(activate);
      browser.tabs.onUpdated.removeListener(update);
    };
  }, []);

  return <main>
    <header className="masthead">
      <div className="mark" aria-hidden="true"><span /></div>
      <h1>FixThis</h1>
    </header>
    {tab?.id !== undefined ? <CapturePanel key={tab.id} tab={tab} target={{ tabId: tab.id, windowId: tab.windowId }} />
      : <p className="section subtle" role="status">{ready ? 'Open a browser tab to start a capture.' : 'Finding the current tab…'}</p>}
  </main>;
}
