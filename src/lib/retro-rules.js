/**
 * Pure helpers for the Ship-and-Tell Rovo agent: the JQL for "the work we're reviewing", the review
 * history kept on each receipt, and the shapes of what the agent sees.
 *
 * Scrum teams pass a sprint ID. Kanban boards have no sprints, so by default the retro covers
 * tickets updated in the last N days (14 unless the user asks for something else).
 */
export const DEFAULT_DAYS = 14;
const MAX_DAYS = 90;

export const buildRetroJql = ({ projectKey, sprintId, days }) => {
  const sprint = Number.parseInt(sprintId, 10);
  if (Number.isInteger(sprint) && sprint > 0) {
    return { jql: `project = "${projectKey}" AND sprint = ${sprint} ORDER BY created ASC`, scope: `sprint ${sprint}` };
  }

  // Clamp to a sensible window; anything unparsable falls back to the default.
  const parsed = Number.parseInt(days, 10);
  const window = Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, MAX_DAYS) : DEFAULT_DAYS;
  return {
    jql: `project = "${projectKey}" AND updated >= -${window}d ORDER BY created ASC`,
    scope: `last ${window} days`,
  };
};

/**
 * The project's accepted tickets, most recently changed first, for the agent's "update
 * requirements" job. Accepted is final, so every ticket in an accepted status counts.
 */
export const buildAcceptedJql = ({ projectKey, accepted = ['Accepted'] }) =>
  `project = "${projectKey}" AND status in (${accepted.map((name) => `"${String(name).replace(/"/g, '\\"')}"`).join(', ')}) ORDER BY updated DESC`;

// --- Review history on the receipt ---

/** How many review events a receipt keeps; older ones are dropped first. */
export const MAX_HISTORY = 20;

/**
 * Add an event to a receipt's review history, so the agent can explain friction later:
 *   { type: 'blocked', reason, at }        CI failed or changes were requested
 *   { type: 'accepted' | 'rejected', note, at }  a PM decided; note = their latest comment, if any
 *   { type: 'scope-changed', at }          new commits arrived after acceptance
 */
export const addHistoryEvent = (history = [], event, max = MAX_HISTORY) => [...history, event].slice(-max);

/** Plain text from an Atlassian Document Format value (e.g. a Jira comment body). */
export const adfToText = (node) => {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return node.text || '';
  const inner = (node.content || []).map(adfToText).join(node.type === 'doc' || node.type === 'bulletList' ? '\n' : '');
  return node.type === 'paragraph' || node.type === 'listItem' ? `${inner}\n` : inner;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The note that goes with a PM's decision: their most recent comment on the ticket, if it was
 * written within a day of the decision. Comments by apps (including Ship-and-Tell) don't count.
 * @param {{ author?: { accountType?: string }, created: string, body: object }[]} comments
 * @param {string} decidedAt ISO timestamp of the status change.
 */
export const decisionNote = (comments = [], decidedAt, maxChars = 300) => {
  const at = Date.parse(decidedAt);
  const human = comments
    .filter((c) => c.author?.accountType !== 'app')
    .filter((c) => Math.abs(Date.parse(c.created) - at) <= DAY_MS)
    .sort((a, b) => Date.parse(b.created) - Date.parse(a.created))[0];
  if (!human) return null;
  const text = adfToText(human.body).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, maxChars) : null;
};

// --- What the agent sees ---

/**
 * One ticket for the retro agent: the receipt reduced to what the agent reasons about.
 * Team-level on purpose: no people beyond what the ticket itself shows.
 */
export const toRetroIssue = (issue, receipt) => ({
  key: issue.key,
  summary: issue.fields?.summary,
  status: issue.fields?.status?.name,
  origin: receipt?.origin || 'planned (no PR receipt)',
  pr: receipt?.pr?.url || null,
  shipped: receipt?.shipped || null,
  userImpact: receipt?.product?.userImpact || null,
  newBehaviours: (receipt?.product?.behaviours || []).map((b) => ({
    text: b.text,
    // A page title, "not covered by requirements", or null when no requirements were configured.
    requirement: b.requirement === null ? 'not covered by requirements' : b.requirement?.title || null,
  })),
  relatedRequirements: (receipt?.product?.related || []).map((page) => ({ id: page.id, title: page.title })),
  history: receipt?.history || [],
  mergedAt: receipt?.mergedAt || null,
});

/** Every configured requirement space once: the defaults plus every repo's spaces. */
export const allRequirementSpaces = ({ defaults = [], byRepo = new Map() }) => {
  const seen = new Map();
  for (const space of [...defaults, ...[...byRepo.values()].flat()]) {
    const id = `${space.key}:${space.rootId || ''}`;
    if (!seen.has(id)) seen.set(id, space);
  }
  return [...seen.values()];
};

/** One requirement page for the agent's catalogue: enough to judge coverage, not the whole page. */
export const toCatalogueEntry = (page, excerptChars = 300) => ({
  id: page.id,
  title: page.title,
  space: page.spaceName,
  url: page.url,
  lastUpdated: page.lastUpdated || null,
  excerpt: (page.text || '').replace(/\s+/g, ' ').trim().slice(0, excerptChars),
});
