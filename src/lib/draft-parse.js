import { parseProduct, parseEngineering } from './product-rules.js';

/**
 * Pure helpers for the ticket drafter: build the prompts and validate the model's replies.
 * Every branch (and so every PR) has exactly one ticket.
 */

// Keep the prompt within a sensible size: patches can be huge.
const MAX_PATCH_CHARS_PER_FILE = 1500;
const MAX_FILES = 40;

/**
 * Find a ticket key the developer already put in the branch name or PR title, e.g.
 * `SHIP-12-fix-login` or "SHIP-12: Fix login". Only keys from our project count.
 * @returns {string|null}
 */
export const findIssueKey = (texts, projectKey) => {
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9])(${projectKey}-\\d+)(?![0-9])`, 'i');
  for (const text of texts) {
    const match = (text || '').match(pattern);
    if (match) return match[1].toUpperCase();
  }
  return null;
};

/**
 * @param {{ branch: string, title?: string, body?: string }} work The branch, plus its PR's
 *   title and description once a PR exists.
 */
const describeChanges = ({ work, commits, files }) => ({
  branch: work.branch,
  ...(work.title ? { pullRequest: { title: work.title, body: (work.body || '').slice(0, 2000) } } : {}),
  commits: commits.map((c) => ({ sha: c.sha, message: c.commit.message.slice(0, 1000) })),
  files: files.slice(0, MAX_FILES).map((f) => ({
    path: f.filename,
    status: f.status,
    patch: (f.patch || '').slice(0, MAX_PATCH_CHARS_PER_FILE),
  })),
});

/**
 * @param {{ id: string, title: string, text: string }[]} [requirements] The team's product
 *   requirements (see buildRequirementsContext); empty when none are configured.
 */
export const buildDraftPrompt = ({ work, commits, files, candidates, requirements = [] }) =>
  JSON.stringify({ ...describeChanges({ work, commits, files }), candidateTickets: candidates, requirements });

export const buildRefinePrompt = ({ work, commits, files, ticket, requirements = [] }) =>
  JSON.stringify({ ...describeChanges({ work, commits, files }), ticket, requirements });

/** Pull the first JSON object out of the model's reply (tolerates code fences). */
const extractJson = (text) => JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));

/**
 * Validate the drafter's single ticket. An unknown key can't be linked (it may be invented),
 * so it becomes a new ticket, falling back to `fallbackSummary` if the model gave none.
 * The Product view is checked against the requirement pages that were sent (see parseProduct).
 * @returns {{ action: 'link'|'create', existingKey?: string, summary?: string, product?: object, engineering?: string[], epicKey?: string }}
 */
export const parseDraft = (text, candidateKeys, fallbackSummary, pages = []) => {
  const ticket = extractJson(text).ticket || {};
  if (ticket.action === 'link' && candidateKeys.includes(ticket.existingKey)) {
    return { action: 'link', existingKey: ticket.existingKey };
  }
  return {
    action: 'create',
    summary: ticket.summary || fallbackSummary,
    product: parseProduct(ticket.product, pages),
    // Older replies (and prompts) used a single "description" string.
    engineering: parseEngineering(ticket.engineering ?? ticket.description),
    epicKey: candidateKeys.includes(ticket.epicKey) ? ticket.epicKey : null,
  };
};

/**
 * Validate a refinement. Anything missing is null, meaning "keep what the ticket has":
 * summary, Product view and Engineering are refreshed independently.
 */
export const parseRefinement = (text, pages = []) => {
  const ticket = extractJson(text).ticket || {};
  const engineering = parseEngineering(ticket.engineering ?? ticket.description);
  return {
    summary: ticket.summary || null,
    product: ticket.product ? parseProduct(ticket.product, pages) : null,
    engineering: engineering.length ? engineering : null,
  };
};
