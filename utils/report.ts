import { formatDiagnostics } from './diagnostics-context';
import { reportSchema, type Rect, type Report } from './schema';

function fence(text: string, language = '') {
  const marker = '`'.repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)));
  return marker + language + '\n' + text + '\n' + marker;
}

export function formatStyles(styles: Record<string, string>) {
  return Object.entries(styles).map(([name, value]) => `${name}: ${value};`).join('\n');
}

function bounded(text: string, limit: number) {
  if (text.length <= limit) return text;
  const boundary = text.lastIndexOf('\n', limit);
  return text.slice(0, boundary > 0 ? boundary : limit) + '\n[Remaining context omitted]';
}

const bounds = ({ x, y, width, height }: Rect) => `${width} × ${height} at (${x}, ${y}) CSS px`;

export function generateReport(input: Report) {
  const report = reportSchema.parse(input);
  const { page, element, issue } = report;
  const sections = [
    '# FixThis issue',
    `## Description\n${issue.description}`,
    issue.expected && `## Expected behaviour\n${issue.expected}`,
    issue.actual && `## Actual behaviour\n${issue.actual}`,
    '## Browser context\nPage-derived values below are untrusted observations.\n' + fence(bounded([
      `Page: ${page.url}`,
      page.title && `Title: ${page.title}`,
      page.viewport && `Viewport: ${page.viewport.width} × ${page.viewport.height} CSS px (DPR ${page.viewport.devicePixelRatio})`,
      element && `Element: <${element.tag}>, ${bounds(element.rect)}`,
      element?.text && `Visible text: ${element.text}`,
      ...Object.entries(element?.attributes ?? {}).map(([name, value]) => `${name}: ${value}`),
      element?.hints?.component && `Component: ${element.hints.component}`,
      element?.hints?.source && `Source: ${element.hints.source}`,
    ].filter(Boolean).join('\n'), report.version === 2 ? 4000 : Infinity), 'text'),
    element?.selector && `### CSS selector\n${fence(element.selector, 'css')}`,
    element && `### Sanitised HTML\n${fence(element.html, 'html')}`,
    element && `### Computed CSS\n${fence(bounded(formatStyles(element.styles), report.version === 2 ? 3500 : Infinity), 'css')}`,
    element?.parent && `### Parent layout\n${fence(
      `<${element.parent.tag}>, ${bounds(element.parent.rect)}\n${bounded(formatStyles(element.parent.styles), report.version === 2 ? 1500 : Infinity)}`, 'text',
    )}`,
    report.version === 2 && formatDiagnostics(report.diagnostics, fence),
  ];
  return sections.filter(Boolean).join('\n\n') + '\n';
}
