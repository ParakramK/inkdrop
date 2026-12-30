import MarkdownIt from 'markdown-it';
import type { Page } from './pages';

const markdown = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false,
});

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

const PAGE_STYLES = `
  :root { color-scheme: light dark; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; line-height: 1.65; color: #1d2433; background: #f6f4ef; }
  * { box-sizing: border-box; }
  body { margin: 0; min-width: 320px; }
  .shell { max-width: 46rem; margin: 0 auto; padding: 3rem 1.5rem 4rem; }
  .wordmark { color: #5b5bd6; font-size: 0.8rem; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; text-decoration: none; }
  .prose { margin-top: 1.5rem; }
  .prose h1, .prose h2, .prose h3 { font-family: Georgia, "Times New Roman", serif; font-weight: 500; line-height: 1.15; letter-spacing: -0.02em; }
  .prose h1 { font-size: clamp(2.25rem, 6vw, 3.25rem); }
  .prose h2 { margin-top: 2.25rem; font-size: 1.75rem; }
  .prose h3 { margin-top: 1.75rem; font-size: 1.35rem; }
  .prose a { color: #4d4dc7; }
  .prose img { max-width: 100%; height: auto; border-radius: 0.5rem; }
  .prose pre { overflow-x: auto; padding: 1rem; border-radius: 0.5rem; background: #e9e5dc; }
  .prose code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
  .prose :not(pre) > code { padding: 0.15em 0.35em; border-radius: 0.3rem; background: #e9e5dc; }
  .prose blockquote { margin-left: 0; padding-left: 1rem; border-left: 3px solid #c5c1d8; color: #5d6475; }
  .prose table { width: 100%; border-collapse: collapse; }
  .prose th, .prose td { padding: 0.5rem; border: 1px solid #d6d2c8; text-align: left; }
  .prose hr { border: 0; border-top: 1px solid #d6d2c8; }
  footer { margin-top: 3rem; padding-top: 1rem; border-top: 1px solid #d6d2c8; color: #5d6475; font-size: 0.875rem; }
  @media (prefers-color-scheme: dark) {
    :root { color: #e8eaf1; background: #12141a; }
    .wordmark { color: #a5a7ff; }
    .prose a { color: #b4b6ff; }
    .prose pre, .prose :not(pre) > code { background: #222733; }
    .prose blockquote, footer { color: #9da3b4; }
    .prose th, .prose td, .prose hr, footer { border-color: #303747; }
  }
`;

function document(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(title)}</title>
    <style>${PAGE_STYLES}</style>
  </head>
  <body>
    <main class="shell">
      ${body}
      <footer><a class="wordmark" href="/">inkdrop</a></footer>
    </main>
  </body>
</html>`;
}

export function renderPublicPage(page: Pick<Page, 'title' | 'markdown'>): string {
  return document(
    `${page.title} — inkdrop`,
    `<article class="prose">${markdown.render(page.markdown)}</article>`,
  );
}

export function renderNotFoundPage(): string {
  return document(
    'Page not found — inkdrop',
    `<article class="prose"><h1>Page not found</h1><p>There is no published page at this link.</p></article>`,
  );
}
