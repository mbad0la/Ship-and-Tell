import { listPrCommits } from '../lib/github';
import { transitionTo, updateReceipt, getReceipt } from '../lib/jira';
import { summariseUsage } from '../lib/trailers';
import { config } from '../lib/config';
import { getWorkForPr, saveWork } from '../lib/store';

/**
 * Queue consumer for merged PRs: attach the PR's AI usage (from commit trailers) to its ticket
 * and close the ticket.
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

  // TODO: if the ticket has other PRs still open, consider leaving it open until they merge.
  const moved = await transitionTo(record.issueKey, config.doneStatus());
  if (!moved) console.warn(`No transition to "${config.doneStatus()}" available for ${record.issueKey}`);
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
