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
