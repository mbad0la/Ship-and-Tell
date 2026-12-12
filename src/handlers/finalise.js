import { listPrCommits } from '../lib/github';
import { updateReceipt, getReceipt, getStatuses, addComment } from '../lib/jira';
import { summariseUsage } from '../lib/trailers';
import { statusNames } from '../lib/config';
import { linkPr } from './work';
import { getWorkForPr, saveWork } from '../lib/store';

/**
 * Queue consumer for merged PRs: attach the PR's AI usage (from commit trailers) to its ticket.
 *
 * Accepted is the final status, so the ticket isn't moved. If the PR was merged before a PM
 * accepted the ticket (possible where the check isn't enforced), say so on the ticket.
 */
export const finalisePr = async (event) => {
  const { owner, repo, number } = event.body;
  const found = await getWorkForPr(owner, repo, number);
  const record = found?.record;
  if (!record?.issueKey) {
    console.warn(`Merged PR ${owner}/${repo}#${number} has no Ship-and-Tell ticket; skipping`);
    return;
  }

  const commits = await listPrCommits(owner, repo, number);
  const usage = summariseUsage(commits.map((c) => c.commit.message));

  // A ticket can be shared by several PRs, so keep usage per PR and roll it up into a total.
  const receipt = (await getReceipt(record.issueKey)) || {};
  const usageByPr = { ...(receipt.usageByPr || {}), [`${owner}/${repo}#${number}`]: usage };
  await updateReceipt(record.issueKey, {
    usageByPr,
    usage: combineUsage(Object.values(usageByPr)),
    mergedAt: new Date().toISOString(),
  });

  // Mark the PR as merged so later status changes on the ticket stop updating its checks.
  await saveWork(found.key, { ...record, mergedAt: new Date().toISOString() });

  // Show the PR as merged in the ticket's links (same link, updated in place).
  if (record.pr) await linkPr(record.issueKey, { owner, repo, ...record.pr }, true);

  const { [record.issueKey]: status } = await getStatuses([record.issueKey]);
  const accepted = statusNames().accepted.some((name) => name.toLowerCase() === status?.toLowerCase());
  if (!accepted) {
    await addComment(record.issueKey, `Ship-and-Tell: PR #${number} was merged before a PM accepted this ticket (status: ${status || 'unknown'}).`);
    console.warn(`${owner}/${repo}#${number} merged while ${record.issueKey} was ${status}`);
  }
};

/** Add up usage summaries from several PRs. */
const combineUsage = (summaries) =>
  summaries.reduce(
    (total, u) => ({
      tokens: total.tokens + u.tokens,
      cost: Math.round((total.cost + u.cost) * 100) / 100,
      turns: total.turns + u.turns,
      models: [...new Set([...total.models, ...u.models])],
      commitsWithUsage: total.commitsWithUsage + u.commitsWithUsage,
    }),
    { tokens: 0, cost: 0, turns: 0, models: [], commitsWithUsage: 0 }
  );
