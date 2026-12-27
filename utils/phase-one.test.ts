import { describe, expect, it } from 'vitest';
import { generateReport } from './report';
import { sanitizeText, sanitizeUrl } from './sanitize';
import { cropPixels } from './screenshot';
import { contentRequestSchema, reportSchema, requestSchema, responseSchema, type Report } from './schema';
import { uploadReport } from './cloud-contract';

const bounds = { x: 1, y: 2, width: 100, height: 25 };
const report: Report = {
  version: 1,
  issue: { description: 'The button clips.', expected: 'Text fits.', actual: '' },
  page: { url: 'https://example.com/settings', title: 'Settings', viewport: { width: 800, height: 600, devicePixelRatio: 2 } },
  element: {
    tag: 'button', text: 'Save', selector: '#save', attributes: { id: 'save' }, styles: { display: 'inline-flex' },
    html: '<button id="save">```</button>', rect: bounds,
    parent: { tag: 'form', rect: bounds, styles: { display: 'grid' } },
  },
};

describe('reports', () => {
  it('includes actionable context, omits blank fields and fences page-controlled backticks', () => {
    const markdown = generateReport(report);
    expect(markdown).toContain('The button clips.');
    expect(markdown).toContain('## Expected behaviour\nText fits.');
    expect(markdown).not.toContain('## Actual behaviour');
    expect(markdown).toContain('800 × 600 CSS px (DPR 2)');
    expect(markdown).toContain('````html\n');
    expect(markdown).toContain('#save');
    expect(markdown).toContain('display: grid;');
    expect(markdown).not.toMatch(/data:image|### Source/);
  });
});

describe('sanitisation', () => {
  it('removes URL credentials, queries, fragments and credential-bearing route segments', () => {
    expect(sanitizeUrl('https://name:pass@example.com/reset/token/short-value?login=1#secret'))
      .toBe('https://example.com/reset/token/redacted');
    expect(sanitizeUrl('javascript:alert(1)')).toBe('');
  });

  it('redacts common credentials and URLs in visible text while preserving labels', () => {
    expect(sanitizeText('Save now\nBearer abcdef123456 password="secret value" https://example.org/a?key=x', 200))
      .toBe('Save now [redacted] [redacted] https://example.org/a');
    expect(sanitizeText('ghp_abcdefghijklmnopqrstuvwxyz0123456789', 200)).toBe('[redacted]');
  });
});

describe('screenshot crops', () => {
  it('clips partial visibility and uses the bitmap-to-viewport ratio at fractional zoom', () => {
    expect(cropPixels({ x: 19.8, y: 25.1, width: 30.4, height: 100 },
      { x: 20, y: 25, width: 100, height: 60 }, 150, 120))
      .toEqual({ x: 0, y: 0, width: 46, height: 120 });
  });

  it('rejects an offscreen or empty element', () => {
    const viewport = { x: 0, y: 0, width: 40, height: 40 };
    expect(cropPixels({ x: 50, y: 2, width: 10, height: 10 }, viewport, 80, 80)).toBeNull();
    expect(cropPixels({ x: 2, y: 2, width: 0, height: 10 }, viewport, 80, 80)).toBeNull();
  });
});

describe('schemas', () => {
  it('accepts local development URLs across capture, recording and upload', () => {
    const local = 'http://127.0.0.1:48914/';
    expect(reportSchema.safeParse({ ...report, page: { ...report.page, url: local } }).success).toBe(true);
    expect(contentRequestSchema.safeParse({ type: 'diagnostics-arm', id: crypto.randomUUID(), origin: 'http://localhost:48914' }).success).toBe(true);
    expect(uploadReport.safeParse({ schemaVersion: 1, id: crypto.randomUUID(), title: 'Synthetic issue',
      pageUrl: local, capturedAt: Date.now(), reportMarkdown: '# Synthetic issue' }).success).toBe(true);
    expect(reportSchema.safeParse({ ...report, page: { ...report.page, url: 'file:///tmp/private' } }).success).toBe(false);
  });
  it('accepts only versioned reports with viewport data and a description', () => {
    expect(reportSchema.safeParse(report).success).toBe(true);
    expect(reportSchema.safeParse({ ...report, version: 2 }).success).toBe(false);
    expect(reportSchema.safeParse({ ...report, issue: { ...report.issue, description: ' ' } }).success).toBe(false);
  });

  it('rejects invalid message targets, payloads and image types', () => {
    expect(requestSchema.safeParse({ type: 'start', tabId: 1, windowId: 2 }).success).toBe(true);
    expect(requestSchema.safeParse({ type: 'start', tabId: -1 }).success).toBe(false);
    expect(requestSchema.safeParse({ type: 'selected', id: 'bad', context: {} }).success).toBe(false);
    expect(responseSchema.safeParse({ ok: true, capture: {
      id: 'bab52ad5-045e-4c91-8600-b07860b5cd80', documentId: 'active', savedAt: 1, context: report,
      screenshot: { url: 'data:image/svg+xml;base64,AAAB', width: 100, height: 100 },
    } }).success).toBe(false);
  });
});
