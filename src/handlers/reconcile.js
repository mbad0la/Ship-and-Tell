import { listPrCommits, listPrFiles, setCommitStatus } from '../lib/github';
import { createProposedIssue, findCandidateIssues, getStatuses, updateIssueText, addComment, updateReceipt } from '../lib/jira';
import { draftTickets, refineTickets } from '../lib/drafter';
import { chooseMode } from '../lib/draft-parse';
import { refreshGate } from '../lib/gate';
import { config } from '../lib/config';
import { prKey, getPr, savePr } from '../lib/store';

/**
 * Queue consumer for PR activity. Runs with a 900s timeout because it calls the LLM.
 *
 * - PR raised            → draft tickets (the only time tickets are created)
 * - later pushes         → refine the same tickets
 * - anything else        → nothing to do
 */
export const reconcilePr = async (event) => {
  const { owner, repo, number, headSha, title, body, url, action } = event.body;
  const key = prKey(owner, repo, number);
  const existing = await getPr(key);
  const hasTickets = Object.keys(existing?.issues || {}).length > 0;

  const mode = chooseMode(action, hasTickets);
  if (mode === 'skip') {
    console.log(`Skipping ${key} (${action}): tickets are only drafted when a PR is raised`);
    return;
  }

  // Show "pending" on the new head commit straight away so nobody merges mid-update.
  await setCommitStatus(owner, repo, headSha, 'pending', 'Ship-and-Tell is updating tickets for this PR…');

  const [commits, files] = await Promise.all([listPrCommits(owner, repo, number), listPrFiles(owner, repo, number)]);
  const pr = { title, body };
  const record = { owner, repo, number, issues: {}, ...existing, title, url, headSha };

  if (mode === 'draft') {
    await draft(record, { pr, commits, files });
  } else {
    await refine(record, { pr, commits, files });
  }

  await savePr(key, record);
  await refreshGate(record);
};

/** PR raised: split the work into tickets, linking existing ones where they fit. */
const draft = async (record, { pr, commits, files }) => {
  const candidates = await findCandidateIssues(`${pr.title} ${commits.map((c) => c.commit.message.split('\n')[0]).join(' ')}`);
  const { tickets, usage } = await draftTickets({ pr, commits, files, candidates });

  for (const ticket of tickets) {
    const linked = ticket.action === 'link';
    const issueKey = linked
      ? ticket.existingKey
      : await createProposedIssue({ summary: ticket.summary, description: withPrLink(ticket.description, record.url), epicKey: ticket.epicKey });

    record.issues[issueKey] = {
      action: ticket.action,
      commitShas: ticket.commitShas,
      // What the ticket says, so refinement can update it without parsing Jira's rich text.
      summary: linked ? candidates.find((c) => c.key === issueKey)?.summary : ticket.summary,
      description: linked ? null : ticket.description,
    };

    await updateReceipt(issueKey, {
      pr: { owner: record.owner, repo: record.repo, number: record.number, url: record.url, title: record.title },
      origin: linked ? 'planned' : 'emergent',
      planned: linked ? 'Existing ticket linked by Ship-and-Tell' : null,
      shipped: ticket.description || null,
      commitShas: ticket.commitShas,
    });
  }

  // Ship-and-Tell's own AI cost, so the app is transparent about what it spends.
  record.drafterUsage = addUsage(record.drafterUsage, usage);
};

/**
 * Later push: reassign commits to the same tickets and refresh what they say.
 *
 * Ticket text belongs to the PM once they've accepted it, so:
 * - tickets Ship-and-Tell created that are still Proposed → summary and description rewritten
 * - tickets already accepted (or later)                     → fields kept, receipt updated, comment added
 * - tickets that existed before the PR                      → never rewritten, receipt updated
 */
const refine = async (record, { pr, commits, files }) => {
  const currentTickets = Object.entries(record.issues).map(([key, issue]) => ({
    key,
    summary: issue.summary || '',
    description: issue.description || '',
  }));

  const { tickets, usage } = await refineTickets({ pr, commits, files, tickets: currentTickets });
  const statuses = await getStatuses(tickets.map((t) => t.key));
  const shortSha = record.headSha.slice(0, 7);

  for (const ticket of tickets) {
    const issue = record.issues[ticket.key];
    const before = { summary: issue.summary, description: issue.description };
    issue.commitShas = ticket.commitShas;

    const changed = (ticket.summary && ticket.summary !== before.summary) || (ticket.description && ticket.description !== before.description);
    if (changed) {
      const stillProposed = statuses[ticket.key]?.toLowerCase() === config.proposedStatus().toLowerCase();

      if (issue.action === 'create' && stillProposed) {
        await updateIssueText(ticket.key, { summary: ticket.summary, description: withPrLink(ticket.description, record.url) });
        issue.summary = ticket.summary || issue.summary;
        issue.description = ticket.description || issue.description;
      } else if (issue.action === 'create') {
        // Accepted already: tell the PM what changed instead of silently rewriting what they approved.
        await addComment(ticket.key, `Ship-and-Tell: scope changed after new commits (up to ${shortSha}).\n${ticket.description || ticket.summary}`);
        // TODO: decide with the team whether a big scope change should send the ticket back to Proposed.
      }
    }

    await updateReceipt(ticket.key, {
      shipped: ticket.description || before.description || null,
      commitShas: ticket.commitShas,
      refinedAt: new Date().toISOString(),
      refinedAtSha: record.headSha,
    });
  }

  record.drafterUsage = addUsage(record.drafterUsage, usage);
};

const withPrLink = (description = '', url) => `${description}\n\nFrom PR: ${url}`;

/** Accumulate Ship-and-Tell's own LLM usage across the draft and every refinement. */
const addUsage = (total = {}, usage = {}) => ({
  input_tokens: (total.input_tokens || 0) + (usage.input_tokens || 0),
  output_tokens: (total.output_tokens || 0) + (usage.output_tokens || 0),
  calls: (total.calls || 0) + 1,
});
