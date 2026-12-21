import api, { route, assumeTrustedRoute } from '@forge/api';
import { config } from './config';
import { htmlToText, selectRequirementPages } from './product-rules';

/**
 * Confluence REST helpers, for the team's product requirements. The app is a Jira app that can
 * also be connected to Confluence on the same site; calls are made as the app.
 */

const confluence = async (path, options = {}) => {
  const response = await api.asApp().requestConfluence(path, {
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
 * The product requirements: every current page in CONFLUENCE_SPACE_KEY, or only the subtree under
 * REQUIREMENTS_ROOT_PAGE_ID, as plain text with a link to each page.
 *
 * Returns null when no space is configured or Confluence can't be reached (e.g. the app isn't
 * connected to Confluence yet). Tickets are still written then, just without requirement tags.
 *
 * @returns {Promise<{ id: string, title: string, url: string, text: string }[] | null>}
 */
export const getRequirements = async () => {
  const spaceKey = config.confluenceSpaceKey();
  if (!spaceKey) return null;
  try {
    const spaces = await confluence(route`/wiki/api/v2/spaces?keys=${spaceKey}&limit=1`);
    const space = spaces?.results?.[0];
    if (!space) {
      console.warn(`Confluence space ${spaceKey} not found, or the app can't see it`);
      return null;
    }

    const pages = [];
    let base = null;
    let next = route`/wiki/api/v2/spaces/${space.id}/pages?status=current&body-format=storage&limit=50`;
    for (let i = 0; next && i < MAX_LIST_REQUESTS; i += 1) {
      const result = await confluence(next);
      base = base || result?._links?.base;
      pages.push(...(result?.results || []));
      // The next link is a path Confluence itself returned.
      next = result?._links?.next ? assumeTrustedRoute(result._links.next) : null;
    }

    return selectRequirementPages(pages, config.requirementsRootPageId()).map((page) => ({
      id: String(page.id),
      title: page.title,
      url: `${base}${page._links?.webui || ''}`,
      text: htmlToText(page.body?.storage?.value || ''),
    }));
  } catch (error) {
    console.warn(`Could not read requirements from Confluence space ${spaceKey}: ${error.message}`);
    return null;
  }
};

/** Add a footer comment (storage format) to a page. */
export const addPageComment = (pageId, storageHtml) =>
  confluence(route`/wiki/api/v2/footer-comments`, {
    method: 'POST',
    body: JSON.stringify({ pageId: String(pageId), body: { representation: 'storage', value: storageHtml } }),
  });
