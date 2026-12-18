import { listWorkflowRuns, listStatuses, listPrReviews, mergePr } from './github';
import { decideReadiness, latestPerWorkflow } from './review-rules';
import { config, STATUS_CONTEXT } from './config';

/**
 * Read CI results and reviews for the PR's head commit and decide whether it's ready
 * (see decideReadiness). Used before proposing a ticket and again before merging it.
 *
 * @param {{ owner: string, repo: string, headSha: string, pr: { number: number } }} record
 */
export const checkReadiness = async ({ owner, repo, headSha, pr }) => {
  const [workflowRuns, statuses, reviews] = await Promise.all([
    listWorkflowRuns(owner, repo, headSha),
    listStatuses(owner, repo, headSha),
    listPrReviews(owner, repo, pr.number),
  ]);
  return decideReadiness({ checkRuns: latestPerWorkflow(workflowRuns), statuses, reviews, ownContext: STATUS_CONTEXT });
};

/**
 * Merge an accepted PR, but only the commit the PM saw and only while it's still ready: CI can
 * fail or a reviewer can ask for changes after acceptance. GitHub also refuses if the PR has
 * conflicts or a newer commit was pushed (the `sha` guard).
 *
 * @returns {Promise<{ merged: boolean, reason?: string }>}
 */
export const mergeAccepted = async (record, readiness) => {
  if (readiness.state !== 'ready') return { merged: false, reason: readiness.reason };
  const { owner, repo, headSha } = record;
  try {
    await mergePr(owner, repo, record.pr.number, headSha, config.mergeMethod());
    return { merged: true };
  } catch (error) {
    return { merged: false, reason: `GitHub refused the merge (${error.message})` };
  }
};
