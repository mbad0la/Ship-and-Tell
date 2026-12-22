import api, { route, assumeTrustedRoute } from '@forge/api';
import { htmlToText, selectRequirementPages } from './product-rules';

/**
 * Confluence REST helpers, for the team's product requirements. The app is a Jira app that can
 * also be connected to Confluence on the same site.
 *
 * Background work (writing tickets, comments on acceptance) runs as the app. The Rovo agent reads
 * requirements as the user chatting with it, so they only see pages they're allowed to open.
 */

const confluence = async (path, options = {}, { asUser = false } = {}) => {
  const requester = asUser ? api.asUser() : api.asApp();
  const response = await requester.requestConfluence(path, {
    ...options,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...options.headers },
  });
  if (!response.ok) throw new Error(`Confluence request failed: ${response.status} ${await response.text()}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
};

// Enough for a requirements space; anything beyond is ignored rather than paged forever.
const MAX_LIST_REQUESTS = 4;

/**
 * One space's requirement pages: every current page, or only the subtree under `rootId`, as plain
 * text with a link to each page and the space it came from.
 */
const getSpaceRequirements = async ({ key, rootId }, as) => {
  const spaces = await confluence(route`/wiki/api/v2/spaces?keys=${key}&limit=1`, {}, as);
  const space = spaces?.results?.[0];
  if (!space) {
    console.warn(`Confluence space ${key} not found, or the app can't see it`);
    return [];
  }

  const pages = [];
  let base = null;
  let next = route`/wiki/api/v2/spaces/${space.id}/pages?status=current&body-format=storage&limit=50`;
  for (let i = 0; next && i < MAX_LIST_REQUESTS; i += 1) {
    const result = await confluence(next, {}, as);
    base = base || result?._links?.base;
    pages.push(...(result?.results || []));
    // The next link is a path Confluence itself returned.
    next = result?._links?.next ? assumeTrustedRoute(result._links.next) : null;
  }

  return selectRequirementPages(pages, rootId).map((page) => ({
    id: String(page.id),
    title: page.title,
    url: `${base}${page._links?.webui || ''}`,
    spaceKey: key,
    spaceName: space.name || key,
    lastUpdated: page.version?.createdAt || null,
    text: htmlToText(page.body?.storage?.value || ''),
  }));
};

/**
 * The product requirements from the given spaces (see spacesForRepo), in the order listed.
 *
 * A space that can't be read is skipped with a warning; the others still count. Returns null when
 * no spaces are given or none could be read (e.g. the app isn't connected to Confluence yet).
 * Tickets are still written then, just without requirement tags.
 *
 * @param {{ key: string, rootId?: string }[]} spaces
 * @param {{ asUser?: boolean }} [as] Read as the current user instead of the app.
 * @returns {Promise<{ id: string, title: string, url: string, spaceKey: string, spaceName: string, lastUpdated: string, text: string }[] | null>}
 */
export const getRequirements = async (spaces = [], as = {}) => {
  if (!spaces.length) return null;
  const pages = [];
  let readAny = false;
  for (const space of spaces) {
    try {
      pages.push(...(await getSpaceRequirements(space, as)));
      readAny = true;
    } catch (error) {
      console.warn(`Could not read requirements from Confluence space ${space.key}: ${error.message}`);
    }
  }
  return readAny ? pages : null;
};

/** Add a footer comment (storage format) to a page. */
export const addPageComment = (pageId, storageHtml) =>
  confluence(route`/wiki/api/v2/footer-comments`, {
    method: 'POST',
    body: JSON.stringify({ pageId: String(pageId), body: { representation: 'storage', value: storageHtml } }),
  });
