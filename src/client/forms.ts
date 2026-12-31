import { MAX_MARKDOWN_BYTES, MAX_TITLE_LENGTH } from '../shared/limits';

export type DraftField = 'title' | 'markdown';

export type DraftError = {
  field: DraftField;
  message: string;
};

export function validateDraft(title: string, markdown: string): DraftError | null {
  if ([...title.trim()].length > MAX_TITLE_LENGTH) {
    return { field: 'title', message: `Title must be at most ${MAX_TITLE_LENGTH} characters.` };
  }
  if (!markdown.trim()) {
    return { field: 'markdown', message: 'Write some Markdown before publishing.' };
  }
  if (new TextEncoder().encode(markdown).length > MAX_MARKDOWN_BYTES) {
    return { field: 'markdown', message: 'Your page is too long. Shorten it and try again.' };
  }
  return null;
}

export function getErrorMessage(payload: unknown, fallback: string): string {
  return typeof payload === 'object' &&
    payload !== null &&
    'error' in payload &&
    typeof payload.error === 'string'
    ? payload.error
    : fallback;
}
