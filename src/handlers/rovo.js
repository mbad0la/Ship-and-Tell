import api, { route } from '@forge/api';
import { config, RECEIPT_PROPERTY } from '../lib/config';
import { buildAcceptedJql } from '../lib/retro-rules';
import { buildRetroJql, toRetroIssue, allRequirementSpaces, toCatalogueEntry } from '../lib/retro-rules';
import { getRequirements, getPage, updatePage, createPage, findSpace } from '../lib/confluence';
import {
  acceptedAt, deliveriesByPage, uncoveredWork, toDeliveredPage, rankDeliveredPages, markdownToStorage, parseIssueKeys, versionMessage, updatedBody,
  validateWrite, writeErrorMessage,
} from '../lib/requirement-update-rules';

/**
 * Rovo actions for the Ship-and-Tell agent. All of them run as the user who is chatting with the agent,
 * so they only see the tickets and pages they're allowed to see.
 */

/**
 * get-receipts: the receipts for the work under review, so the agent can reason about planned vs
 * emergent work, friction (blocked, rejected, scope changes), drift, and how shipped work relates
 * to the product requirements.
 *
 * Scope is a sprint when `sprintId` is given, otherwise the last `days` days (default 14),
 * which is what Kanban teams need since they have no sprints.
 */
export const getReceipts = async (payload) => {
  const { jql, scope } = buildRetroJql({ projectKey: config.projectKey(), sprintId: payload?.sprintId, days: payload?.days });

  const response = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql, maxResults: 100, fields: ['summary', 'status', 'labels'], properties: [RECEIPT_PROPERTY] }),
  });
  if (!response.ok) return { error: `Could not search for tickets (${response.status}).` };

  const { issues = [] } = await response.json();
  // TODO: paginate with nextPageToken when there are more than 100 issues.

  return {
    scope,
    issues: issues.map((issue) => toRetroIssue(issue, issue.properties?.[RECEIPT_PROPERTY] || null)),
  };
};

/**
 * get-requirements: every configured requirement page (title, space, last updated, a short
 * excerpt), so the agent can tell which requirements got work, which were untouched, and where
 * shipped work isn't covered. Optionally limited to one space.
 *
 * The spaces are the ones Ship-and-Tell is configured with (CONFLUENCE_SPACE_KEYS and
 * REQUIREMENTS_BY_REPO). Read as the user: pages they can't open are simply not listed.
 */
export const getRequirementCatalog = async (payload) => {
  const wanted = (payload?.spaceKey || '').trim().toUpperCase();
  const spaces = allRequirementSpaces(config.requirementSpaces())
    .filter((space) => !wanted || space.key.toUpperCase() === wanted);
  if (spaces.length === 0) {
    return { error: wanted ? `${wanted} is not one of the configured requirement spaces.` : 'No requirement spaces are configured.' };
  }

  const pages = await getRequirements(spaces, { asUser: true });
  if (!pages) return { error: 'Could not read the requirement spaces from Confluence.' };

  return {
    spaces: spaces.map((space) => space.key),
    // Pages without text (section pages that only list their children) aren't requirements.
    requirements: pages.filter((page) => page.text.trim()).map((page) => toCatalogueEntry(page)),
  };
};

/** The configured requirement spaces, optionally only the one the user named. */
const requirementSpaces = (spaceKey) => {
  const wanted = (spaceKey || '').trim().toUpperCase();
  return allRequirementSpaces(config.requirementSpaces()).filter((space) => !wanted || space.key.toUpperCase() === wanted);
};

// Requirement pages are read a few at a time, to stay well inside the action's time limit.
const PAGE_BATCH = 8;
const MAX_PAGES = 40;

/**
 * get-delivered-work: the requirement pages that accepted tickets relate to, with each page's
 * current text and the tickets delivered against it, plus the accepted behaviours no page covers. Found from the tickets: every receipt names
 * the requirement pages its work relates to, and how. A delivery is "new" when it was accepted
 * after the page was last edited, so those pages are the ones to update first.
 *
 * This is step one of updating requirements: the agent shows what was delivered, discusses the
 * new text with the user, and only then calls update-requirement-page or create-requirement-page.
 * Everything is read as the user, and only pages in the configured requirement spaces are listed.
 */
export const getDeliveredWork = async (payload) => {
  const spaces = requirementSpaces(payload?.spaceKey);
  if (spaces.length === 0) {
    return { error: payload?.spaceKey ? `${payload.spaceKey} is not one of the configured requirement spaces.` : 'No requirement spaces are configured.' };
  }
  const days = Number(payload?.days) > 0 ? Math.min(Number(payload.days), 365) : null;
  const since = days ? new Date(Date.now() - days * 86400000).toISOString() : undefined;

  const response = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql: buildAcceptedJql({ projectKey: config.projectKey(), accepted: config.acceptedStatuses() }),
      maxResults: 100,
      fields: ['summary', 'statuscategorychangedate'],
      properties: [RECEIPT_PROPERTY],
    }),
  });
  if (!response.ok) return { error: `Could not search for accepted tickets (${response.status}).` };
  const { issues = [] } = await response.json();
  // TODO: paginate with nextPageToken when there are more than 100 accepted tickets.

  const tickets = issues.map((issue) => {
    const receipt = issue.properties?.[RECEIPT_PROPERTY] || null;
    return {
      key: issue.key,
      summary: issue.fields?.summary,
      acceptedAt: acceptedAt(receipt, issue.fields?.statuscategorychangedate),
      related: receipt?.product?.related || [],
      userImpact: receipt?.product?.userImpact || null,
      behaviours: receipt?.product?.behaviours || [],
    };
  });
  const byPage = [...deliveriesByPage(tickets, { since }).values()].slice(0, MAX_PAGES);

  // Read each page as it is now, and keep only pages in the requirement spaces.
  const allowed = await allowedSpaceIds(spaces);
  const delivered = [];
  for (let i = 0; i < byPage.length; i += PAGE_BATCH) {
    const results = await Promise.all(byPage.slice(i, i + PAGE_BATCH).map(async (entry) => {
      try {
        const page = await getPage(entry.id, { asUser: true });
        const space = allowed.get(page.spaceId);
        if (!space) return null;
        return toDeliveredPage({ ...page, spaceKey: space.key, spaceName: space.name }, entry.deliveries);
      } catch (error) {
        console.warn(`Could not read requirement page ${entry.id}: ${error.message}`);
        return null;
      }
    }));
    delivered.push(...results.filter(Boolean));
  }

  const ranked = rankDeliveredPages(delivered);
  // Behaviours no page describes yet: candidates for an addition to a page, or a new page.
  const uncovered = uncoveredWork(tickets, { since });
  return {
    spaces: spaces.map((space) => space.key),
    period: days ? `last ${days} days` : 'all time',
    acceptedTickets: tickets.length,
    pages: ranked,
    uncovered,
    note: ranked.length || uncovered.length ? undefined : 'No accepted ticket relates to a requirement page in these spaces yet.',
  };
};

/** The configured requirement spaces the user can see, by space id → { key, name }. */
const allowedSpaceIds = async (spaces = requirementSpaces()) => {
  const ids = new Map();
  for (const space of spaces) {
    try {
      const found = await findSpace(space.key, { asUser: true });
      if (found) ids.set(String(found.id), { key: space.key, name: found.name || space.key });
    } catch (error) {
      console.warn(`Could not look up requirement space ${space.key}: ${error.message}`);
    }
  }
  return ids;
};

/**
 * update-requirement-page: write the text the user agreed to onto a requirement page, as the user.
 * "append" (default) adds it at the end and keeps the rest of the page untouched; "replace"
 * rewrites the body. Either way Confluence keeps the previous version in the page history.
 * Only pages in the configured requirement spaces can be changed.
 */
export const updateRequirementPage = async (payload) => {
  const mode = payload?.mode || 'append';
  const invalid = validateWrite({ content: payload?.content, mode });
  if (invalid) return { error: invalid };
  if (!payload?.pageId) return { error: 'Which page? Pass the page id from get-delivered-work.' };

  try {
    const page = await getPage(String(payload.pageId).trim(), { asUser: true });
    const spaceKey = (await allowedSpaceIds()).get(page.spaceId)?.key;
    if (!spaceKey) return { error: 'That page is not in one of the configured requirement spaces, so Ship-and-Tell will not change it.' };

    const issueKeys = parseIssueKeys(payload?.issueKeys);
    const saved = await updatePage({
      id: page.id,
      title: page.title,
      storage: updatedBody(page.storage, markdownToStorage(payload.content), mode),
      version: page.version,
      message: versionMessage(issueKeys),
    }, { asUser: true });
    console.log(`Requirement page ${page.id} in ${spaceKey} updated (${mode}) to version ${saved.version}`);
    return {
      updated: true,
      title: page.title,
      url: saved.url || page.url,
      version: saved.version,
      mode,
      note: 'The previous version is kept in the page history and can be restored from there.',
    };
  } catch (error) {
    console.warn(`Could not update requirement page ${payload.pageId}: ${error.message}`);
    return { error: writeErrorMessage(error.status, 'update the page') };
  }
};

/**
 * create-requirement-page: a new requirement page with the text the user agreed to, as the user,
 * in a configured requirement space. A draft by default, so the PM publishes it after a last look.
 */
export const createRequirementPage = async (payload) => {
  const invalid = validateWrite({ content: payload?.content, title: payload?.title, needsTitle: true });
  if (invalid) return { error: invalid };
  const [space] = requirementSpaces(payload?.spaceKey);
  if (!space || !payload?.spaceKey) {
    return { error: 'Which space? Pass one of the configured requirement space keys.' };
  }

  try {
    const found = await findSpace(space.key, { asUser: true });
    if (!found) return { error: `The space ${space.key} was not found, or you cannot see it.` };
    const draft = payload?.publish !== true;
    const page = await createPage({
      spaceId: found.id,
      title: String(payload.title).trim(),
      storage: markdownToStorage(payload.content),
      // Under the given page, else under the space's requirements root when one is configured.
      parentId: payload?.parentId || space.rootId,
      draft,
    }, { asUser: true });
    console.log(`Requirement page ${page.id} created in ${space.key} (${draft ? 'draft' : 'published'})`);
    return {
      created: true,
      title: String(payload.title).trim(),
      url: page.url.startsWith('http') ? page.url : `${found.base}${page.url}`,
      status: draft ? 'draft (only you can see it until you publish it)' : 'published',
    };
  } catch (error) {
    console.warn(`Could not create a requirement page in ${space.key}: ${error.message}`);
    return { error: writeErrorMessage(error.status, 'create the page') };
  }
};
