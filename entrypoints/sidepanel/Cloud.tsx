import { browser } from 'wxt/browser';
import { useEffect, useState } from 'react';
import config from '../../utils/cloud-config.json';
import { byteLength, CLOUD_LIMITS, normalizeUpload, uploadReport, type Metadata, type Receipt, type UploadReport } from '../../utils/cloud-contract';
import { cloudResponse, type CloudRequest } from '../../utils/cloud-messages';
import { type Screenshot } from '../../utils/schema';
import { agents, configuration, type Agent } from './agent-config';

type ReportInput = { markdown: string; title: string; pageUrl?: string; capturedAt?: number; screenshot?: Screenshot };

async function request(message: CloudRequest) {
  const result = cloudResponse.parse(await browser.runtime.sendMessage(message));
  if (!result.ok) {
    const error = new Error(result.error);
    error.name = result.code;
    throw error;
  }
  return result;
}

async function prepareImage(screenshot: Screenshot): Promise<NonNullable<UploadReport['screenshot']>> {
  const [prefix, base64] = screenshot.url.split(',', 2);
  if (base64 && base64.length <= CLOUD_LIMITS.screenshotBytes / 3 * 4) {
    return { mimeType: prefix?.startsWith('data:image/png') ? 'image/png' : 'image/jpeg', base64 };
  }
  const blob = await (await fetch(screenshot.url)).blob();
  const bitmap = await createImageBitmap(blob);
  try {
    for (const edge of [1200, 900, 650]) {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
      const context = canvas.getContext('2d');
      if (!context) break;
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const resized = await canvas.convertToBlob({ type: 'image/jpeg', quality: .85 });
      if (resized.size > CLOUD_LIMITS.screenshotBytes) continue;
      const bytes = new Uint8Array(await resized.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return { mimeType: 'image/jpeg', base64: btoa(binary) };
    }
  } finally {
    bitmap.close();
  }
  throw new Error('The screenshot could not fit the upload limit. Send the report without it.');
}

export default function Cloud({ report }: { report: ReportInput }) {
  const [connected, setConnected] = useState(false);
  const [checking, setChecking] = useState(true);
  const [agent, setAgent] = useState<Agent>('Codex');
  const [environment, setEnvironment] = useState(false);
  const [token, setToken] = useState('');
  const [recent, setRecent] = useState<Metadata[]>();
  const [draft, setDraft] = useState<UploadReport>();
  const [sourceImage, setSourceImage] = useState<Screenshot>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [denied, setDenied] = useState(false);
  const [confirm, setConfirm] = useState<'rotate' | 'delete' | 'disconnect'>();
  const mcpUrl = config.origin + '/mcp';

  useEffect(() => {
    let alive = true;
    void request({ type: 'cloud-status' }).then((state) => {
      if (alive) setConnected(Boolean(state.connected));
    }).catch(() => { if (alive) setError('Chrome could not read the FixThis connection.'); })
      .finally(() => { if (alive) setChecking(false); });
    return () => { alive = false; };
  }, []);

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label);
    setError('');
    setMessage('');
    try { await action(); }
    catch (failure) {
      if (failure instanceof Error && failure.name === 'UNAUTHORIZED') setDenied(true);
      setError(failure instanceof Error ? failure.message : 'FixThis could not complete the operation.');
    } finally { setBusy(''); }
  }

  async function grantAndConnect() {
    const allowed = await browser.permissions.request({ origins: [config.origin + '/*'] });
    if (!allowed) throw new Error('Cloud access was declined. Local reports are still available.');
    await request({ type: 'cloud-pair' });
    setConnected(true);
    setDenied(false);
    setMessage('Workspace connected. Choose your agent and copy its configuration.');
  }

  async function refreshUploads() {
    const result = await request({ type: 'cloud-check' });
    setRecent(result.reports ?? []);
    setDenied(false);
  }

  function review() {
    const frozen = normalizeUpload({ schemaVersion: 1, id: crypto.randomUUID(), title: report.title.trim().slice(0, 120),
      reportMarkdown: report.markdown, pageUrl: report.pageUrl, capturedAt: report.capturedAt ?? Date.now() });
    if (byteLength(frozen.reportMarkdown) > CLOUD_LIMITS.markdownBytes) {
      throw new Error('The report exceeds 24 KiB. Shorten the description or omit more evidence, then prepare it again.');
    }
    setDraft(uploadReport.parse(frozen));
    setSourceImage(report.screenshot);
    setAttempted(false);
    setReceipt(undefined);
  }

  async function confirmAction() {
    if (!confirm) return;
    if (confirm === 'rotate') {
      await request({ type: 'cloud-rotate', confirmed: true });
      setMessage('Agent token rotated. Copy the new configuration and update your agent.');
    } else {
      await request(confirm === 'delete' ? { type: 'cloud-delete-workspace', confirmed: true }
        : { type: 'cloud-disconnect', confirmed: true });
      setConnected(false);
      setRecent(undefined);
      setDraft(undefined);
      setReceipt(undefined);
      setDenied(false);
      setMessage(confirm === 'delete' ? 'Workspace deleted.' : 'Disconnected locally.');
    }
    setToken('');
    setConfirm(undefined);
  }

  if (!config.origin) return null;
  const label = busy || (checking ? 'Checking saved connection' : denied ? 'Credential invalid or revoked'
    : connected ? 'Connected' : 'Not connected');
  return <section className="section issue" aria-labelledby="cloud-heading">
    <div className="section-heading"><h2 id="cloud-heading">MCP Connection</h2><span role="status" className="subtle">{label}</span></div>
    {!connected && <button disabled={checking || Boolean(busy)} onClick={() => void run('Pairing', grantAndConnect)}>Connect Coding Agent</button>}
    {connected && <details>
      <summary>Agent setup and workspace</summary>
      <div className="optional">
        <label>Agent <select value={agent} onChange={(event) => setAgent(event.target.value as Agent)}>
          {agents.map((name) => <option key={name}>{name}</option>)}
        </select></label>
        {agent === 'Codex' && <label className="evidence-option"><input type="checkbox" checked={environment}
          onChange={(event) => setEnvironment(event.target.checked)} />Use an environment variable</label>}
        <p className="subtle">Merge the configuration into private user settings. Claude Code, OpenCode and the Codex environment option require FIXTHIS_MCP_TOKEN.</p>
        <div className="actions">
          <button disabled={Boolean(busy)} onClick={() => void run('Copying configuration', async () => {
            const result = await request({ type: 'cloud-reveal' });
            await navigator.clipboard.writeText(configuration(agent, mcpUrl, result.readToken!, environment));
            setMessage('MCP configuration copied.');
          })}>Copy MCP Configuration</button>
          <button disabled={Boolean(busy)} onClick={() => void run('Copying URL', async () => {
            await navigator.clipboard.writeText(mcpUrl); setMessage('MCP URL copied.');
          })}>Copy MCP URL</button>
          <button disabled={Boolean(busy)} onClick={() => token ? setToken('') : void run('Showing agent token', async () => {
            setToken((await request({ type: 'cloud-reveal' })).readToken!);
          })}>{token ? 'Hide Agent Token' : 'Show Agent Token'}</button>
          {token && <button onClick={() => void run('Copying token', async () => { await navigator.clipboard.writeText(token); setMessage('Agent token copied.'); })}>Copy Agent Token</button>}
        </div>
        {token && <pre tabIndex={0}>{token}</pre>}
        <div className="actions">
          <button disabled={Boolean(busy)} onClick={() => void run('Checking connection', refreshUploads)}>Check Connection</button>
          <button disabled={Boolean(busy)} onClick={() => void run('Requesting cloud access', grantAndConnect)}>Allow Cloud Access</button>
          <button disabled={Boolean(busy)} onClick={() => setConfirm('rotate')}>Rotate Agent Token</button>
          <button disabled={Boolean(busy)} onClick={() => setConfirm('delete')}>Delete Private Workspace</button>
          <button disabled={Boolean(busy)} onClick={() => setConfirm('disconnect')}>Disconnect Locally</button>
        </div>
        {confirm && <div className="error">
          <p>{confirm === 'rotate' ? 'Rotate the read token and revoke the current agent configuration?' :
            confirm === 'delete' ? 'Delete all uploaded reports and revoke both credentials?' :
              'Remove local credentials? Remote data can remain until expiry.'}</p>
          <div className="actions"><button disabled={Boolean(busy)} onClick={() => void run('Updating workspace', confirmAction)}>Confirm</button>
            <button disabled={Boolean(busy)} onClick={() => setConfirm(undefined)}>Cancel</button></div>
        </div>}
        <a href={config.origin + '/docs/#troubleshooting'} target="_blank" rel="noreferrer">Connection troubleshooting</a>
        {recent && <div>
          <h3>Recent uploads</h3>
          {recent.length === 0 && <p className="subtle">No unexpired reports.</p>}
          {recent.map((upload) => <div className="evidence-details" key={upload.id}>
            <span>{upload.title}</span><span className="subtle">{upload.id} · Expires {new Date(upload.expiresAt).toLocaleString()}</span>
            <button disabled={Boolean(busy)} onClick={() => void run('Deleting report', async () => {
              await request({ type: 'cloud-delete-report', id: upload.id });
              setRecent((previous) => previous?.filter((item) => item.id !== upload.id));
              if (receipt?.id === upload.id) { setReceipt(undefined); setDraft(undefined); }
              setMessage('Uploaded report deleted.');
            })}>Delete Uploaded Report</button>
          </div>)}
        </div>}
      </div>
    </details>}
    {!draft && <button disabled={!connected || !report.markdown || Boolean(busy)} onClick={() => void run('Preparing review', async () => review())}>Send to Agent</button>}
    {draft && !receipt && <div className="issue">
      <p>This report will be stored privately for 24 hours after you approve Send.</p>
      <pre tabIndex={0}>{draft.reportMarkdown}</pre>
      {sourceImage && <label className="evidence-option"><input type="checkbox" checked={Boolean(draft.screenshot)}
        disabled={Boolean(busy) || attempted} onChange={(event) => {
          const include = event.target.checked;
          void run('Preparing screenshot', async () => {
            setDraft({ ...draft, screenshot: include ? await prepareImage(sourceImage) : undefined });
          });
        }} />Include reviewed screenshot</label>}
      {draft.screenshot && <img className="screenshot" alt="Exact screenshot included in this upload"
        src={`data:${draft.screenshot.mimeType};base64,${draft.screenshot.base64}`} />}
      <div className="actions">
        <button className="primary" disabled={Boolean(busy)} onClick={() => void run('Sending', async () => {
          setAttempted(true);
          const result = await request({ type: 'cloud-upload', report: draft });
          setReceipt(result.receipt);
          setDenied(false);
          setMessage('Report uploaded. Ask your coding agent to retrieve it.');
        })}>{attempted ? 'Retry Same Report' : 'Approve and Send'}</button>
        <button disabled={Boolean(busy)} onClick={() => { setDraft(undefined); setError(''); }}>Close Review</button>
      </div>
    </div>}
    {receipt && <div className="issue">
      <p>Uploaded <code>{receipt.id}</code></p>
      <p className="subtle">Expires {new Date(receipt.expiresAt).toLocaleString()} · {receipt.hasScreenshot ? 'Screenshot included' : 'Markdown only'}</p>
      <div className="actions">
        <button onClick={() => void run('Copying prompt', async () => {
          await navigator.clipboard.writeText(`Use FixThis to retrieve report ${receipt.id}, investigate the captured debugging evidence, and fix the issue in the current project.`);
          setMessage('Agent prompt copied.');
        })}>Copy Agent Prompt</button>
        <button onClick={() => void run('Copying prompt', async () => {
          await navigator.clipboard.writeText('Fix the latest bug captured by FixThis.');
          setMessage('Latest-report prompt copied.');
        })}>Copy Latest Bug Prompt</button>
        <button disabled={!report.markdown || Boolean(busy)} onClick={() => void run('Preparing review', async () => review())}>Review Another Report</button>
      </div>
    </div>}
    {message && <p className="hint" role="status">{message}</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}
