export type EditablePage = {
  slug: string;
  title: string;
  markdown: string;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type PageDraft = {
  title: string;
  markdown: string;
  slug: string;
};

export function parseEditablePage(payload: unknown): EditablePage | null {
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('slug' in payload) ||
    typeof payload.slug !== 'string' ||
    !('title' in payload) ||
    typeof payload.title !== 'string' ||
    !('markdown' in payload) ||
    typeof payload.markdown !== 'string' ||
    !('createdAt' in payload) ||
    typeof payload.createdAt !== 'string' ||
    !('updatedAt' in payload) ||
    typeof payload.updatedAt !== 'string' ||
    !('version' in payload) ||
    typeof payload.version !== 'number' ||
    !Number.isInteger(payload.version) ||
    payload.version < 1
  ) {
    return null;
  }
  return {
    slug: payload.slug,
    title: payload.title,
    markdown: payload.markdown,
    createdAt: payload.createdAt,
    updatedAt: payload.updatedAt,
    version: payload.version,
  };
}

export function draftAfterSave(
  current: PageDraft,
  submitted: PageDraft,
  saved: EditablePage,
): PageDraft {
  return {
    title: current.title === submitted.title ? saved.title : current.title,
    markdown: current.markdown === submitted.markdown ? saved.markdown : current.markdown,
    slug: current.slug === submitted.slug ? saved.slug : current.slug,
  };
}

export function slugAfterLoadFailure(currentSlug: string | null, attemptedSlug: string): string {
  return currentSlug ?? attemptedSlug;
}

export function shouldOfferReload(status: number, message: string): boolean {
  return status === 409 && message === 'Page was modified concurrently';
}
