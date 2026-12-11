import { listPrCommits, listPrFiles, setCommitStatus } from '../lib/github';
import { createProposedIssue, findCandidateIssues, getIssueSummary, getStatuses, updateIssueText, addComment, updateReceipt } from '../lib/jira';
import { draftTicket, refineTicket } from '../lib/drafter';
import { chooseMode, findIssueKey } from '../lib/draft-parse';
import { refreshGate } from '../lib/gate';
import { config } from '../lib/config';
import { prKey, getPr, savePr } from '../lib/store';

/**
 * Queue consumer for PR activity. Every PR has exactly one ticket.
 * Runs with a 900s timeout because it calls the LLM.
 *
 * - PR raised     → find or draft the PR's ticket (the only time a ticket is created)
 * - later pushes  → refine that same ticket
 * - anything else → nothing to do
 */
export const reconcilePr = async (event) => {
  const { owner, repo, number, headSha, title, body, branch, url, action } = event.body;
  const key = prKey(owner, repo, number);
  const existing = await getPr(key);

  const mode = chooseMode(action, Boolean(existing?.issueKey));
  if (mode === 'skip') {
    console.log(`Skipping ${key} (${action}): a PR's ticket is only drafted when the PR is raised`);
    return;
  }

  // Show "pending" on the new head commit straight away so nobody merges mid-update.
  await setCommitStatus(owner, repo, headSha, 'pending', 'Ship-and-Tell is updating this PR\'s ticket…');

  const [commits, files] = await Promise.all([listPrCommits(owner, repo, number), listPrFiles(owner, repo, number)]);
  const pr = { title, body };
  const record = { owner, repo, number, ...existing, title, url, headSha, commitShas: commits.map((c) => c.sha) };

  if (mode === 'draft') {
    await draft(record, { pr, branch, commits, files });
  } else {
    await refine(record, { pr, commits, files });
  }

  await savePr(key, record);
  await refreshGate(record);
};

/**
 * PR raised: pick its one ticket.
 *  1. A key in the branch name or PR title (e.g. SHIP-12-fix-login) → link it, no LLM call.
 *  2. Otherwise Claude links one clearly matching open ticket, or a new one is created in Proposed.
 */
const draft = async (record, { pr, branch, commits, files }) => {
  const explicitKey = findIssueKey([branch, pr.title], config.projectKey());
  const explicitSummary = explicitKey ? await getIssueSummary(explicitKey) : null;

  let ticket;
  if (explicitSummary !== null) {
    ticket = { action: 'link', existingKey: explicitKey, summary: explicitSummary };
  } else {
    const candidates = await findCandidateIssues(`${pr.title} ${commits.map((c) => c.commit.message.split('\n')[0]).join(' ')}`);
    const { ticket: drafted, usage } = await draftTicket({ pr, commits, files, candidates });
    record.drafterUsage = addUsage(record.drafterUsage, usage);
    ticket = drafted.action === 'link'
      ? { ...drafted, summary: candidates.find((c) => c.key === drafted.existingKey)?.summary }
      : drafted;
  }

  const linked = ticket.action === 'link';
  record.issueKey = linked
    ? ticket.existingKey
    : await createProposedIssue({ summary: ticket.summary, description: withPrLink(ticket.description, record.url), epicKey: ticket.epicKey });

  // What the ticket says, so refinement can update it without parsing Jira's rich text.
  record.issue = { action: ticket.action, summary: ticket.summary || null, description: linked ? null : ticket.description };

  await updateReceipt(record.issueKey, {
    pr: { owner: record.owner, repo: record.repo, number: record.number, url: record.url, title: record.title },
    origin: linked ? 'planned' : 'emergent',
    planned: linked ? 'Existing ticket linked by Ship-and-Tell' : null,
    shipped: ticket.description || null,
    commitShas: record.commitShas,
  });
};

/**
 * Later push: refresh the PR's ticket so it describes the whole PR.
 *
 * Ticket text belongs to the PM once they've acted on it, so:
 * - ticket Ship-and-Tell created, still Proposed → summary and description rewritten
 * - ticket already Accepted (or later)           → fields kept, receipt updated, comment added
 * - ticket Rejected, or existed before the PR    → never rewritten, receipt updated
 */
const refine = async (record, { pr, commits, files }) => {
  const issueKey = record.issueKey;
  const { [issueKey]: status } = await getStatuses([issueKey]);
  const is = (name) => status?.toLowerCase() === name.toLowerCase();

  const { refined, usage } = await refineTicket({
    pr,
    commits,
    files,
    ticket: { key: issueKey, summary: record.issue.summary || '', description: record.issue.description || '' },
  });
  record.drafterUsage = addUsage(record.drafterUsage, usage);

  const changed =
    (refined.summary && refined.summary !== record.issue.summary) ||
    (refined.description && refined.description !== record.issue.description);

  if (changed && record.issue.action === 'create' && !is(config.rejectedStatus())) {
    if (is(config.proposedStatus())) {
      await updateIssueText(issueKey, { summary: refined.summary, description: withPrLink(refined.description, record.url) });
      record.issue.summary = refined.summary || record.issue.summary;
      record.issue.description = refined.description || record.issue.description;
    } else {
      // Accepted already: tell the PM what changed instead of silently rewriting what they approved.
      await addComment(issueKey, `Ship-and-Tell: the PR's scope changed after new commits (up to ${record.headSha.slice(0, 7)}).\n${refined.description || refined.summary}`);
      // TODO: decide with the team whether a big scope change should send the ticket back to Proposed.
    }
  }

  await updateReceipt(issueKey, {
    shipped: refined.description || record.issue.description || null,
    commitShas: record.commitShas,
    refinedAt: new Date().toISOString(),
    refinedAtSha: record.headSha,
  });
};

const withPrLink = (description = '', url) => `${description}\n\nFrom PR: ${url}`;

/** Accumulate Ship-and-Tell's own LLM usage across the draft and every refinement. */
const addUsage = (total = {}, usage = {}) => ({
  input_tokens: (total.input_tokens || 0) + (usage.input_tokens || 0),
  output_tokens: (total.output_tokens || 0) + (usage.output_tokens || 0),
  calls: (total.calls || 0) + 1,
});
