# FixThis

FixThis is a Chrome extension that captures a UI element’s markup, layout and a cropped screenshot. It formats your issue notes and the selected element’s context as Markdown for coding agents.

## Develop locally

Use Node.js 22.12+ and the pnpm version in `package.json`. Run `pnpm install --frozen-lockfile`, then `pnpm dev` to start WXT’s development browser. Run `pnpm typecheck` and `pnpm test` for local checks.

## Install in Chrome

1. Run `pnpm build`, or open a successful [Build FixThis run](https://github.com/Pruthviraj141/FixThis/actions/workflows/build.yml). Download the **FixThis-chrome** artifact and extract the enclosed `FixThis-chrome.zip`.
2. In Chrome 118+, open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked**. Choose `.output/chrome-mv3` for a local build or the extracted directory containing `manifest.json`.
3. Click the FixThis toolbar icon on a website, then **Select Element**. You can change the selection shortcut in `chrome://extensions/shortcuts`.
4. Select an element, optionally capture its screenshot, and describe the issue. Open **Preview report** to review the Markdown before copying. Screenshots can be copied or downloaded separately.

Chrome restricts access to browser pages and the Chrome Web Store. The picker can inspect top-level elements and open shadow roots. Embedded frames are treated as elements of their containing page.

Captures stay in Chrome session storage for up to six tabs and are cleared when their pages navigate or close, or when Chrome or the extension reloads. FixThis sends no capture data externally. It omits form values and redacts recognised credentials in page context. Inspect the screenshot before sharing, especially when a site renders sensitive information as an image or canvas.

## Runtime diagnostics

On the page you want to debug, open FixThis and choose **Start Diagnostics** before reproducing the bug. Chrome requires the debugger permission and shows its native debugging warning while attached. Only one tab records at a time. Closing the tab or leaving its origin ends recording.

Review **Console**, **Network**, or **Timeline**. Select an element if it helps, describe the issue, then choose **Capture Context**. Review the report and choose which evidence to include before copying. **Refresh Context** updates the snapshot. **Stop Diagnostics** detaches Chrome and preserves the results. **Clear Diagnostics** removes them.

FixThis keeps roughly the last minute locally with event and size limits. Stack locations may reference generated code, and nearby events do not establish cause. Bounded text or JSON error previews require a live debugger connection and are included only after review. Review captured evidence for secrets before sharing.

## Connect a coding agent

Open **MCP Connection** in FixThis and create your private workspace. Copy the configuration for your agent into its private user settings. Review a captured report and choose **Send to Agent**. The agent can then retrieve the report when you ask. Clipboard export stays local.

- [Documentation](https://fixthis.pruthvi141.workers.dev/docs/)
- [Streamable HTTP MCP endpoint](https://fixthis.pruthvi141.workers.dev/mcp)
- [REST OpenAPI contract](https://fixthis.pruthvi141.workers.dev/openapi.json)

FixThis sends only reports you approve, with screenshots excluded by default. Cloud reports expire after 24 hours and are removed by scheduled cleanup. Workspaces expire after 90 days of inactivity. You can delete reports or revoke both credentials by deleting the workspace. Review reports for secrets before sharing.

## Develop and deploy the Worker

Use the same frozen pnpm install as the extension. Run these commands from the repository root:

```sh
pnpm worker:check
pnpm worker:test
pnpm exec wrangler d1 migrations apply fixthis-db --local --config worker/wrangler.jsonc
pnpm exec wrangler dev --config worker/wrangler.jsonc --ip 127.0.0.1 --port 48913
```

Run `pnpm worker:smoke` in another terminal to verify REST and both MCP protocol modes with synthetic reports. The script deletes its test workspaces.

For an authenticated manual deployment:

```sh
pnpm exec wrangler whoami
pnpm exec wrangler d1 migrations apply fixthis-db --remote --config worker/wrangler.jsonc
pnpm exec wrangler deploy --config worker/wrangler.jsonc
```

The **Deploy FixThis Worker** GitHub Actions workflow runs on demand. In GitHub, open **Settings → Secrets and variables → Actions → New repository secret**. Add `CLOUDFLARE_ACCOUNT_ID` for the intended account and `CLOUDFLARE_API_TOKEN` with only the account permissions required for Workers deployment and D1 migrations. Keep Wrangler OAuth credentials on your machine.
