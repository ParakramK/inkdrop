import { describe, expect, it } from 'vitest';
import { MAX_MARKDOWN_BYTES, MAX_TITLE_LENGTH } from '../shared/limits';
import { getErrorMessage, validateDraft } from './forms';

describe('draft validation', () => {
  it('accepts valid title and Markdown', () => {
    expect(validateDraft('Title', '# Heading')).toBeNull();
  });

  it('bounds title length by Unicode characters', () => {
    expect(validateDraft('📝'.repeat(MAX_TITLE_LENGTH), 'Body')).toBeNull();
    expect(validateDraft('📝'.repeat(MAX_TITLE_LENGTH + 1), 'Body')).toEqual({
      field: 'title',
      message: `Title must be at most ${MAX_TITLE_LENGTH} characters.`,
    });
  });

  it('requires non-blank Markdown', () => {
    expect(validateDraft('Title', '   ')).toEqual({
      field: 'markdown',
      message: 'Write some Markdown before publishing.',
    });
  });

  it('bounds Markdown bytes', () => {
    expect(validateDraft('Title', 'a'.repeat(MAX_MARKDOWN_BYTES + 1))).toEqual({
      field: 'markdown',
      message: 'Your page is too long. Shorten it and try again.',
    });
  });
});

describe('API error messages', () => {
  it('uses server errors and falls back for unknown payloads', () => {
    expect(getErrorMessage({ error: 'Slug already taken' }, 'Fallback')).toBe('Slug already taken');
    expect(getErrorMessage({ error: 7 }, 'Fallback')).toBe('Fallback');
    expect(getErrorMessage(null, 'Fallback')).toBe('Fallback');
  });
});
