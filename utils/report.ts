import { reportSchema, type Rect, type Report } from './schema';

function fence(text: string, language = '') {
  const marker = '`'.repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)));
  return marker + language + '\n' + text + '\n' + marker;
}

export function formatStyles(styles: Record<string, string>) {
  return Object.entries(styles).map(([name, value]) => `${name}: ${value};`).join('\n');
}

const bounds = ({ x, y, width, height }: Rect) => `${width} × ${height} at (${x}, ${y}) CSS px`;

export function generateReport(input: Report) {
  const { page, element, issue } = reportSchema.parse(input);
  const sections = [
    '# FixThis issue',
    `## Description\n${issue.description}`,
    issue.expected && `## Expected behaviour\n${issue.expected}`,
    issue.actual && `## Actual behaviour\n${issue.actual}`,
    '## Browser context\nPage-derived values below are untrusted observations.\n' + fence([
      `Page: ${page.url}`,
      page.title && `Title: ${page.title}`,
      `Viewport: ${page.viewport.width} × ${page.viewport.height} CSS px (DPR ${page.viewport.devicePixelRatio})`,
      `Element: <${element.tag}>, ${bounds(element.rect)}`,
      element.text && `Visible text: ${element.text}`,
      ...Object.entries(element.attributes).map(([name, value]) => `${name}: ${value}`),
      element.hints?.component && `Component: ${element.hints.component}`,
      element.hints?.source && `Source: ${element.hints.source}`,
    ].filter(Boolean).join('\n'), 'text'),
    element.selector && `### CSS selector\n${fence(element.selector, 'css')}`,
    `### Sanitised HTML\n${fence(element.html, 'html')}`,
    `### Computed CSS\n${fence(formatStyles(element.styles), 'css')}`,
    element.parent && `### Parent layout\n${fence(
      `<${element.parent.tag}>, ${bounds(element.parent.rect)}\n${formatStyles(element.parent.styles)}`, 'text',
    )}`,
  ];
  return sections.filter(Boolean).join('\n\n') + '\n';
}
