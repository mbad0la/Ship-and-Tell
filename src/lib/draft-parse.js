/**
 * Pure helpers for the ticket drafter: decide what to do with a PR event, build the prompts,
 * and validate the model's replies. Every PR has exactly one ticket.
 */

// Keep the prompt within a sensible size: patches can be huge.
const MAX_PATCH_CHARS_PER_FILE = 1500;
const MAX_FILES = 40;

/**
 * Decide what a pull_request webhook should do.
 *
 * The PR's ticket is drafted only when the PR is raised. Every later push refines that same
 * ticket; it never creates another one.
 *
 * @param {string}  action     GitHub's pull_request action.
 * @param {boolean} hasTicket  Whether this PR already has its Ship-and-Tell ticket.
 * @returns {'draft'|'refine'|'skip'}
 */
export const chooseMode = (action, hasTicket) => {
  // "Raised" = opened ready for review, or a draft PR marked ready. Reopening a PR that
  // already has a ticket carries on refining it.
  const raised = ['opened', 'ready_for_review', 'reopened'].includes(action);
  if (hasTicket) return ['synchronize', 'ready_for_review', 'reopened'].includes(action) ? 'refine' : 'skip';
  return raised ? 'draft' : 'skip'; // e.g. pushes to a PR opened before the app was installed
};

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

const describeChanges = ({ pr, commits, files }) => ({
  pullRequest: { title: pr.title, body: (pr.body || '').slice(0, 2000) },
  commits: commits.map((c) => ({ sha: c.sha, message: c.commit.message.slice(0, 1000) })),
  files: files.slice(0, MAX_FILES).map((f) => ({
    path: f.filename,
    status: f.status,
    patch: (f.patch || '').slice(0, MAX_PATCH_CHARS_PER_FILE),
  })),
});

export const buildDraftPrompt = ({ pr, commits, files, candidates }) =>
  JSON.stringify({ ...describeChanges({ pr, commits, files }), candidateTickets: candidates });

export const buildRefinePrompt = ({ pr, commits, files, ticket }) =>
  JSON.stringify({ ...describeChanges({ pr, commits, files }), ticket });

/** Pull the first JSON object out of the model's reply (tolerates code fences). */
const extractJson = (text) => JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));

/**
 * Validate the drafter's single ticket. An unknown key can't be linked (it may be invented),
 * so it becomes a new ticket — falling back to the PR title if the model gave no summary.
 * @returns {{ action: 'link'|'create', existingKey?: string, summary?: string, description?: string, epicKey?: string }}
 */
export const parseDraft = (text, candidateKeys, prTitle) => {
  const ticket = extractJson(text).ticket || {};
  if (ticket.action === 'link' && candidateKeys.includes(ticket.existingKey)) {
    return { action: 'link', existingKey: ticket.existingKey };
  }
  return {
    action: 'create',
    summary: ticket.summary || prTitle,
    description: ticket.description || '',
    epicKey: candidateKeys.includes(ticket.epicKey) ? ticket.epicKey : null,
  };
};

/** Validate a refinement: just the refreshed summary and description (either may be missing). */
export const parseRefinement = (text) => {
  const { summary, description } = extractJson(text).ticket || {};
  return { summary: summary || null, description: description || null };
};
