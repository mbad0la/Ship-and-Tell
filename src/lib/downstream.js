import { config, statusNames, DOWNSTREAM_PROPERTY, DOWNSTREAM_LABEL } from './config';
import {
  addComment, createIssue, getIssueProperty, getIssueSummary, getStatusCategories, linkBlocks, setIssueProperty,
} from './jira';
import { getWork, getWorkKeysForIssue } from './store';
import { parseDownstreamRepos, downstreamFor, planBlockers, buildBlockerTicket, evaluateTransition } from './blocker-rules';

/**
 * Downstream test blockers (see blocker-rules.js for the rules).
 *
 *   runDownstreamCheck   when a PR is raised or updated: give every downstream repo a test ticket
 *                        that blocks the shipped ticket, and record the check against the head commit.
 *   checkTransition      the workflow validator: may this ticket move from Proposed to Accepted or Rejected?
 *
 * Runs as the app: the dependencies come from the admin page, not the Teamwork Graph.
 */

const downstreamMap = () => parseDownstreamRepos(config.downstreamRepos());

/**
 * Run the check for one branch's ticket. Idempotent: re-runs only create tickets for repos that
 * don't have one yet. Failures are recorded per repo (the validator then refuses), never thrown.
 *
 * @param {string} workKey The branch's KVS key; the check is pinned to its head commit.
 * @param {{ owner: string, repo: string, issueKey?: string, headSha: string, pr?: object, issue?: { summary?: string } }} record
 */
export const runDownstreamCheck = async (workKey, record) => {
  if (!record.issueKey || !record.pr || record.mergedAt) return;
  const upstreamRepo = `${record.owner}/${record.repo}`;
  const previous = (await getIssueProperty(record.issueKey, DOWNSTREAM_PROPERTY)) || {};
  const { create, keep } = planBlockers({
    ownRepo: upstreamRepo,
    downstreamRepos: downstreamFor(record, downstreamMap()),
    existingBlockers: previous.blockers || [],
  });

  const created = [];
  const failed = [];
  if (create.length > 0) {
    const shipped = { key: record.issueKey, summary: record.issue?.summary || (await getIssueSummary(record.issueKey)) };
    for (const downstreamRepo of create) {
      try {
        const ticket = buildBlockerTicket({ downstreamRepo, upstreamRepo, shipped, pr: record.pr });
        const issueKey = await createIssue({ ...ticket, labels: [DOWNSTREAM_LABEL] });
        await linkBlocks(issueKey, record.issueKey);
        created.push({ repo: downstreamRepo, issueKey });
      } catch (error) {
        console.warn(`Could not create the ${downstreamRepo} test ticket for ${record.issueKey}: ${error.message}`);
        failed.push(downstreamRepo);
      }
    }
  }

  await setIssueProperty(record.issueKey, DOWNSTREAM_PROPERTY, {
    checkedAt: new Date().toISOString(),
    heads: { ...(previous.heads || {}), [workKey]: record.headSha },
    blockers: [...keep, ...created],
    failed,
  });
  if (created.length > 0) {
    await addComment(record.issueKey, `Ship-and-Tell: before this can be accepted, these downstream repos must be tested: ${created
      .map((blocker) => `${blocker.issueKey} (${blocker.repo})`).join(', ')}.`);
  }
  console.log(`Downstream check for ${record.issueKey} at ${record.headSha.slice(0, 7)}: ` +
    `${created.length} created, ${keep.length} kept, ${failed.length} failed`);
};

/**
 * Workflow validator: may the ticket make this transition? Called by Jira with the issue and the
 * transition's from/to status ids. Errors refuse the transition (the gate fails closed) with a
 * message saying why.
 *
 * @returns {Promise<{ result: boolean, errorMessage?: string }>}
 */
export const checkTransition = async ({ issueKey, fromStatus, targetStatus }) => {
  const workKeys = await getWorkKeysForIssue(issueKey);
  const workRecords = (await Promise.all(workKeys.map(async (key) => ({ key, record: await getWork(key) }))))
    .filter(({ record }) => record)
    .map(({ key, record }) => ({ key, headSha: record.headSha, owner: record.owner, repo: record.repo }));
  const map = downstreamMap();
  const hasDownstream = workRecords.some((work) => downstreamFor(work, map).length > 0);

  const checkRecord = await getIssueProperty(issueKey, DOWNSTREAM_PROPERTY);
  const blockerKeys = (checkRecord?.blockers || []).map((blocker) => blocker.issueKey);
  const categories = await getStatusCategories(blockerKeys);
  const blockers = blockerKeys.map((key) => ({ issueKey: key, status: categories[key]?.status, statusCategory: categories[key]?.category }));

  const decision = evaluateTransition({ fromStatus, targetStatus, checkRecord, workRecords, blockers, hasDownstream, names: statusNames() });
  return decision.ok ? { result: true } : { result: false, errorMessage: decision.message };
};
