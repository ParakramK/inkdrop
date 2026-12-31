import { describe, expect, it } from 'vitest';
import {
  draftAfterSave,
  parseEditablePage,
  shouldOfferReload,
  slugAfterLoadFailure,
  type EditablePage,
} from './edit-helpers';

const page: EditablePage = {
  slug: 'my-page',
  title: 'Saved title',
  markdown: '# Saved',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  version: 1,
};

describe('editable page parsing', () => {
  it('accepts a page with a positive integer version', () => {
    expect(parseEditablePage(page)).toEqual(page);
  });

  it('rejects malformed payloads and versions', () => {
    expect(parseEditablePage(null)).toBeNull();
    expect(parseEditablePage({ ...page, version: 0 })).toBeNull();
    expect(parseEditablePage({ ...page, version: 1.5 })).toBeNull();
    expect(parseEditablePage({ ...page, markdown: 3 })).toBeNull();
  });
});

describe('edit page recovery', () => {
  it('restores the loaded slug when loading another slug fails', () => {
    expect(slugAfterLoadFailure('first-page', 'missing-page')).toBe('first-page');
    expect(slugAfterLoadFailure(null, 'missing-page')).toBe('missing-page');
  });

  it('keeps edits typed while a save request is in flight', () => {
    const submitted = { title: 'Before', markdown: '# Before', slug: 'my-page' };
    const current = { title: 'After', markdown: '# After', slug: 'renamed-page' };

    expect(draftAfterSave(current, submitted, page)).toEqual(current);
    expect(draftAfterSave(submitted, submitted, page)).toEqual({
      title: page.title,
      markdown: page.markdown,
      slug: page.slug,
    });
  });

  it('offers reload only for concurrent version conflicts', () => {
    expect(shouldOfferReload(409, 'Page was modified concurrently')).toBe(true);
    expect(shouldOfferReload(409, 'Slug already taken')).toBe(false);
    expect(shouldOfferReload(404, 'Page not found')).toBe(false);
    expect(shouldOfferReload(401, 'Invalid credentials')).toBe(false);
  });
});
