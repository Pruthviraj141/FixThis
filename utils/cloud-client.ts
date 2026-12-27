import { browser } from 'wxt/browser';
import { z } from 'zod';
import config from './cloud-config.json';
import { cloudErrorSchema, metadataSchema, pairingSchema, readToken, receiptSchema, workspaceSchema } from './cloud-contract';
import { cloudRequest, type CloudRequest, type CloudResult } from './cloud-messages';

const name = 'fixthis:cloud-credentials';
const credentials = pairingSchema.pick({ workspaceId: true, managementToken: true, readToken: true });
const reports = z.object({ reports: z.array(metadataSchema).max(10) });

class CloudError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

async function api(path: string, method: string, token?: string, body?: unknown) {
  if (!config.origin) throw new CloudError('UNCONFIGURED', 'This build is ready for local reports. Cloud sharing is unavailable.');
  if (!await browser.permissions.contains({ origins: [config.origin + '/*'] })) {
    throw new CloudError('PERMISSION', 'Allow FixThis to contact its cloud service before continuing.');
  }
  const headers = new Headers({ Accept: 'application/json' });
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  let result: Response;
  try {
    result = await fetch(config.origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(12_000) });
  } catch {
    throw new CloudError('OFFLINE', 'Could not reach FixThis. Check your connection and try again.');
  }
  if (result.status === 204) return undefined;
  const data: unknown = await result.json().catch(() => null);
  if (!result.ok) {
    const error = cloudErrorSchema.safeParse(data).data?.error;
    throw new CloudError(result.status === 401 ? 'UNAUTHORIZED' : error?.code ?? 'SERVER_UNAVAILABLE',
      error?.message ?? 'The FixThis service could not complete the request.');
  }
  return data;
}

export function registerCloudClient() {
  const trustedStorage = browser.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).then(() => true, () => false);
  const url = config.origin ? config.origin + '/mcp' : undefined;
  let inProgress = false;

  async function handle(message: CloudRequest): Promise<CloudResult> {
    if (!await trustedStorage) throw new CloudError('STORAGE', 'Chrome could not restrict credential storage to trusted extension pages.');
    const saved = credentials.safeParse((await browser.storage.local.get(name))[name]).data;
    if (message.type === 'cloud-status') return { connected: Boolean(saved), mcpUrl: url };
    if (message.type === 'cloud-pair') {
      if (!saved) {
        const paired = pairingSchema.parse(await api('/api/v1/workspaces', 'POST'));
        if (paired.mcpUrl !== url) throw new CloudError('ENDPOINT', 'The service returned an unexpected MCP endpoint.');
        await browser.storage.local.set({ [name]: credentials.parse(paired) });
      }
      return { connected: true, mcpUrl: url };
    }
    if (!saved) throw new CloudError('NOT_CONNECTED', 'Connect a private workspace first.');
    const token = saved.managementToken;
    switch (message.type) {
      case 'cloud-reveal': return { readToken: saved.readToken, mcpUrl: url };
      case 'cloud-check': {
        const workspace = workspaceSchema.parse(await api('/api/v1/workspace', 'GET', token));
        return { workspace, ...reports.parse(await api('/api/v1/bugs', 'GET', token)) };
      }
      case 'cloud-rotate': {
        const value = z.object({ readToken }).parse(await api('/api/v1/workspace/rotate-read-token', 'POST', token));
        await browser.storage.local.set({ [name]: { ...saved, readToken: value.readToken } });
        return { connected: true };
      }
      case 'cloud-delete-workspace':
        await api('/api/v1/workspace', 'DELETE', token);
        await browser.storage.local.remove(name);
        return { connected: false };
      case 'cloud-disconnect':
        await browser.storage.local.remove(name);
        return { connected: false };
      case 'cloud-delete-report':
        await api('/api/v1/bugs/' + message.id, 'DELETE', token);
        return {};
      case 'cloud-upload':
        return { receipt: receiptSchema.parse(await api('/api/v1/bugs', 'POST', token, message.report)) };
    }
  }

  browser.runtime.onMessage.addListener((raw, sender, respond) => {
    if (sender.id !== browser.runtime.id || sender.tab || sender.url !== browser.runtime.getURL('/sidepanel.html')) return;
    const parsed = cloudRequest.safeParse(raw);
    if (!parsed.success) return;
    if (inProgress) {
      respond({ ok: false, code: 'BUSY', error: 'Wait for the current cloud operation to finish.' });
      return;
    }
    inProgress = true;
    void handle(parsed.data).then(
      (value) => respond({ ok: true, ...value }),
      (failure: unknown) => respond({ ok: false, code: failure instanceof CloudError ? failure.code : 'SERVER_UNAVAILABLE',
        error: failure instanceof CloudError ? failure.message.slice(0, 500) : 'FixThis could not complete the cloud operation.' }),
    ).finally(() => { inProgress = false; });
    return true;
  });
}
