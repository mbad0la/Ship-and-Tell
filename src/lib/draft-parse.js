/**
 * Pure helpers for the ticket drafter: build the prompt and validate the model's reply.
 */

// Keep the prompt within a sensible size: patches can be huge.
const MAX_PATCH_CHARS_PER_FILE = 1500;
const MAX_FILES = 40;

export const buildUserPrompt = ({ pr, commits, files, candidates }) =>
  JSON.stringify({
    pullRequest: { title: pr.title, body: (pr.body || '').slice(0, 2000) },
    commits: commits.map((c) => ({ sha: c.sha, message: c.commit.message.slice(0, 1000) })),
    files: files.slice(0, MAX_FILES).map((f) => ({
      path: f.filename,
      status: f.status,
      patch: (f.patch || '').slice(0, MAX_PATCH_CHARS_PER_FILE),
    })),
    candidateTickets: candidates,
  });

/**
 * Decide what a pull_request webhook should do.
 *
 * Tickets are drafted only when the PR is raised. Every later push refines the tickets that
 * were drafted for it; it never creates new ones.
 *
 * @param {string}  action      GitHub's pull_request action.
 * @param {boolean} hasTickets  Whether this PR already has Ship-and-Tell tickets.
 * @returns {'draft'|'refine'|'skip'}
 */
export const chooseMode = (action, hasTickets) => {
  // "Raised" = opened ready for review, or a draft PR marked ready. Reopening a PR that
  // already has tickets carries on refining them.
  const raised = ['opened', 'ready_for_review', 'reopened'].includes(action);
  if (hasTickets) return ['synchronize', 'ready_for_review', 'reopened'].includes(action) ? 'refine' : 'skip';
  return raised ? 'draft' : 'skip'; // e.g. pushes to a PR opened before the app was installed
};

export const buildRefinePrompt = ({ pr, commits, files, tickets }) =>
  JSON.stringify({
    pullRequest: { title: pr.title, body: (pr.body || '').slice(0, 2000) },
    tickets,
    commits: commits.map((c) => ({ sha: c.sha, message: c.commit.message.slice(0, 1000) })),
    files: files.slice(0, MAX_FILES).map((f) => ({
      path: f.filename,
      status: f.status,
      patch: (f.patch || '').slice(0, MAX_PATCH_CHARS_PER_FILE),
    })),
  });

/** Pull the first JSON object out of the model's reply (tolerates code fences). */
const extractJson = (text) => JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));

/**
 * Validate a refinement: only this PR's ticket keys are allowed, and every current commit ends
 * up on exactly one ticket. Commits the model forgot go to the first ticket, so nothing is lost.
 */
export const parseRefinement = (text, knownShas, ticketKeys) => {
  const { tickets = [] } = extractJson(text);
  const byKey = new Map();
  const claimed = new Set();

  for (const t of tickets) {
    if (!ticketKeys.includes(t.key) || byKey.has(t.key)) continue;
    const commitShas = (t.commitShas || []).filter((sha) => knownShas.includes(sha) && !claimed.has(sha));
    commitShas.forEach((sha) => claimed.add(sha));
    byKey.set(t.key, { key: t.key, summary: t.summary || null, description: t.description || null, commitShas });
  }

  // Every ticket stays on the PR even if the model left it out.
  for (const key of ticketKeys) {
    if (!byKey.has(key)) byKey.set(key, { key, summary: null, description: null, commitShas: [] });
  }

  const unclaimed = knownShas.filter((sha) => !claimed.has(sha));
  if (unclaimed.length > 0 && ticketKeys.length > 0) byKey.get(ticketKeys[0]).commitShas.push(...unclaimed);

  return [...byKey.values()];
};

export const parseDraft = (text, knownShas, candidateKeys) => {
  const { tickets = [] } = extractJson(text);

  // Guard against hallucinations: unknown keys become "create", unknown SHAs are dropped.
  return tickets
    .map((t) => ({
      ...t,
      action: t.action === 'link' && candidateKeys.includes(t.existingKey) ? 'link' : 'create',
      commitShas: (t.commitShas || []).filter((sha) => knownShas.includes(sha)),
    }))
    .filter((t) => t.action === 'link' || t.summary);
};
