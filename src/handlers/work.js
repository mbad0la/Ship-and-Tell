import { compareBranch, setCommitStatus } from '../lib/github';
import {
  createIssue, findCandidateIssues, getIssueSummary, getAssigneeId, assignIssue, getStatusInfo, updateIssueText, addComment, transitionTo, updateReceipt, upsertRemoteLink, setStartDateIfEmpty,
  appendReceiptHistory,
} from '../lib/jira';
import { draftTicket, refineTicket } from '../lib/drafter';
import { getRequirements } from '../lib/confluence';
import { findAccountIdByEmail, teamConfluenceSpaces, suggestAssignee } from '../lib/graph';
import { pickPusherEmail, chooseRequirementSpaces, relatedPages, assignmentComment, addDeveloper } from '../lib/graph-rules';
import {
  buildDescriptionDoc, describeAsText, parseEngineering, spacesForRepo, orderRequirements, changeSignals,
} from '../lib/product-rules';
import { findIssueKey } from '../lib/draft-parse';
import { shouldStart, canRewrite, buildPrRemoteLink, addPusher, buildSourceFooter, toJiraDate } from '../lib/work-rules';
import { decideReadyMove, isAccepted } from '../lib/review-rules';
import { checkReadiness, mergeAccepted } from '../lib/readiness';
import { refreshGate } from '../lib/gate';
import { config, statusNames } from '../lib/config';
import { workKey, getWork, saveWork } from '../lib/store';
import { runDownstreamCheck } from '../lib/downstream';

/**
 * Queue consumer for branch work. Every branch has exactly one ticket, and the PR raised from
 * the branch carries the same ticket. Runs with a 900s timeout because it calls the LLM.
 *
 *   push (first)  → find or create the branch's ticket, move it to In Progress
 *   push (later)  → refine the same ticket
 *   PR raised     → once CI is green and no changes are requested, move the ticket to Proposed
 *                   (the PR check then waits for a PM); failing CI or a review moves it to Blocked
 *   evaluate      → CI finished or a review was left: re-check Proposed vs Blocked
 *
 * Events for one branch are processed one at a time (see the concurrency key in webhook.js).
 */
export const processBranchWork = async (event, context) => {
  const { kind, owner, repo, branch, baseBranch, headSha, pr, pushedBy, pusherEmail } = event.body;
  const key = workKey(owner, repo, branch);
  if (kind === 'evaluate') return reEvaluate(key, headSha);
  const record = { owner, repo, branch, pr: null, ...(await getWork(key)), baseBranch, headSha };
  if (pr) record.pr = { number: pr.number, url: pr.url, title: pr.title, createdAt: pr.createdAt };
  const pushersBefore = record.pushers?.length || 0;
  record.pushers = addPusher(record.pushers, pushedBy);
  const newPusher = record.pushers.length > pushersBefore;

  // With a PR open, show "pending" on the new head commit straight away so nobody merges mid-update.
  if (record.pr && !record.mergedAt) {
    await setCommitStatus(owner, repo, headSha, 'pending', 'Updating review…');
  }

  const { commits = [], files = [] } = await compareBranch(owner, repo, baseBranch, headSha);
  record.commitShas = commits.map((c) => c.sha);
  // What the LLM sees: the branch, plus the PR's title and description once there is one.
  const work = { branch, title: record.pr?.title, body: pr?.body };

  if (commits.length > 0) {
    // The team's product requirements, for the ticket's Product view: the Confluence spaces of the
    // team that owns this Jira space (from the Teamwork Graph), then the spaces mapped to this repo
    // (or the defaults), with the pages most related to this push first, so they're the ones that
    // fit in the prompt. None found, or Confluence unreachable: the ticket is still written,
    // without requirement tags.
    const installContext = context?.installContext;
    const { spaces, accountId } = await requirementSpaces({ owner, repo, pusherEmail, commits, installContext });
    const requirements = orderRequirements((await getRequirements(spaces)) || [], changeSignals({ work, commits, files }));
    if (!record.issueKey) {
      await start(key, record, { work, commits, files, requirements, graph: { accountId, installContext } });
    } else if (kind === 'push') {
      await refine(record, { work, commits, files, newPusher, requirements });
    }
    await recordDeveloper(record, accountId);
  } else {
    console.log(`${key} has no commits ahead of ${baseBranch}; nothing to draft or refine`);
  }

  // Save before proposing: the readiness check calls GitHub and can fail, and the branch's PR link
  // must survive that, or a PM accepting or rejecting the ticket would never reach the PR.
  await saveWork(key, record);
  // Downstream test tickets, pinned to this head commit, before a PM can see the ticket in Proposed.
  if (record.pr) await runDownstreamCheck(key, record).catch((error) => console.warn(`Downstream check failed for ${record.issueKey}: ${error.message}`));
  if (kind === 'pr-raised' && record.issueKey) await propose(record);
  await refreshGate(record);
};

/**
 * Where to read product requirements from for this push. The Teamwork Graph is asked, as the
 * pusher, for the Confluence spaces of the team that owns the Jira space; spaces configured for
 * the repo are added after them. If the pusher can't be matched to an Atlassian account, or the
 * graph has nothing, the configured spaces are used alone.
 */
const requirementSpaces = async ({ owner, repo, pusherEmail, commits, installContext }) => {
  const configured = spacesForRepo({ owner, repo }, config.requirementSpaces());
  const email = pickPusherEmail({ pusherEmail, commits });
  const accountId = email ? await findAccountIdByEmail(email) : null;
  const graphSpaces = accountId ? await teamConfluenceSpaces(accountId, installContext) : null;
  const { spaces, source } = chooseRequirementSpaces({ graphSpaces, configured });
  // Log the decision, never the email: logs are visible to every app contributor.
  console.log(`Requirement spaces for ${owner}/${repo} from ${source}: ${spaces.map((space) => space.key).join(', ') || 'none'}` +
    (accountId ? '' : email ? ' (pusher email has no Atlassian account)' : ' (no usable pusher email)'));
  return { spaces, accountId };
};

/**
 * Remember who did the work (everyone who pushed), as Atlassian accounts, on the ticket's receipt.
 * The "Not the developer" workflow condition (manifest.yml) reads it so they can't approve their
 * own work. This is not the Jira reporter: Ship-and-Tell creates the tickets.
 */
const recordDeveloper = async (record, accountId) => {
  if (!record.issueKey || !accountId) return;
  const developers = addDeveloper(record.developers, accountId);
  if (developers === record.developers) return;
  record.developers = developers;
  await updateReceipt(record.issueKey, { developers });
};

/**
 * Give an unassigned ticket an owner from the Teamwork Graph (see suggestAssignee), with a comment
 * saying why. Skipped when the pusher has no Atlassian account; never fails the push.
 */
const assignFromGraph = async (issueKey, product, { accountId, installContext }) => {
  if (!accountId) return;
  try {
    if (await getAssigneeId(issueKey)) return; // someone already owns it: leave it alone
    const suggestion = await suggestAssignee({ accountId, installContext, pages: relatedPages(product) });
    if (!suggestion) return;
    await assignIssue(issueKey, suggestion.accountId);
    await addComment(issueKey, assignmentComment(suggestion));
    console.log(`Assigned ${issueKey} from the Teamwork Graph (${suggestion.basis})`);
  } catch (error) {
    console.warn(`Could not assign ${issueKey} from the Teamwork Graph: ${error.message}`);
  }
};

/**
 * First push on a branch (or a PR raised from a branch we haven't seen): pick its one ticket.
 *  1. A key in the branch name or PR title (e.g. SHIP-12-fix-login) → link it, no LLM call.
 *  2. Otherwise Claude links one clearly matching open ticket, or a new ticket is created.
 * Either way the ticket ends up In Progress.
 */
const start = async (key, record, { work, commits, files, requirements, graph = {} }) => {
  const explicitKey = findIssueKey([record.branch, record.pr?.title], config.projectKey());
  const explicitSummary = explicitKey ? await getIssueSummary(explicitKey) : null;

  let ticket;
  if (explicitSummary !== null) {
    ticket = { action: 'link', existingKey: explicitKey, summary: explicitSummary };
  } else {
    const candidates = await findCandidateIssues(`${record.pr?.title || ''} ${commits.map((c) => c.commit.message.split('\n')[0]).join(' ')}`);
    const { ticket: drafted, usage } = await draftTicket({ work, commits, files, candidates, requirements, fallbackSummary: record.pr?.title || humanise(record.branch) });
    record.drafterUsage = addUsage(record.drafterUsage, usage);
    ticket = drafted.action === 'link'
      ? { ...drafted, summary: candidates.find((c) => c.key === drafted.existingKey)?.summary }
      : drafted;
  }

  const createdByApp = ticket.action === 'create';
  record.issueKey = createdByApp
    ? await createIssue({ summary: ticket.summary, description: describeTicket(ticket, record), epicKey: ticket.epicKey })
    : ticket.existingKey;
  // What the ticket says, so refinement can update it without parsing Jira's rich text.
  record.issue = {
    createdByApp,
    summary: ticket.summary || null,
    product: createdByApp ? ticket.product : null,
    engineering: createdByApp ? ticket.engineering : null,
  };

  // Save the branch → ticket link immediately. If a later step fails and the queue retries,
  // the retry sees the ticket and refines it instead of creating a duplicate.
  await saveWork(key, record);
  console.log(`${createdByApp ? 'Created' : 'Linked'} ${record.issueKey} for ${record.owner}/${record.repo} branch ${record.branch}`);

  // New tickets start in the workflow's initial status; linked ones may still be To Do.
  const status = await getStatusInfo(record.issueKey);
  if (createdByApp || shouldStart(status?.categoryKey)) await moveTo(record.issueKey, config.inProgressStatus());
  await assignFromGraph(record.issueKey, ticket.product, graph);

  await updateReceipt(record.issueKey, {
    branch: { repo: `${record.owner}/${record.repo}`, name: record.branch },
    pr: record.pr,
    origin: createdByApp ? 'emergent' : 'planned',
    planned: createdByApp ? null : 'Existing ticket linked by Ship-and-Tell',
    shipped: createdByApp ? describeAsText(ticket.product, ticket.engineering) || null : null,
    product: record.issue.product,
    commitShas: record.commitShas,
  });
};

/**
 * Later push: refresh the ticket so it describes everything on the branch, Product view included.
 *
 * Ticket text belongs to the PM once they've acted on it, so:
 * - created by Ship-and-Tell, still In Progress or Proposed → summary and description rewritten
 * - already Accepted (or later)                              → fields kept, comment added
 * - Rejected, or a ticket that existed before the branch     → never rewritten
 * The receipt is updated in every case. A linked ticket's description is never rewritten, but its
 * Product view is still kept current until a PM decides, for the requirements write-back.
 */
const refine = async (record, { work, commits, files, newPusher, requirements }) => {
  const names = statusNames();
  const status = await getStatusInfo(record.issueKey);
  // Records from before the Product view kept a single description string.
  const current = {
    summary: record.issue.summary || null,
    product: record.issue.product || null,
    engineering: record.issue.engineering || parseEngineering(record.issue.description),
  };

  const { refined, usage } = await refineTicket({
    work,
    commits,
    files,
    requirements,
    ticket: { key: record.issueKey, summary: current.summary || '', product: current.product, engineering: current.engineering },
  });
  record.drafterUsage = addUsage(record.drafterUsage, usage);

  const next = {
    summary: refined.summary || current.summary,
    product: refined.product || current.product,
    engineering: refined.engineering || current.engineering,
  };
  const textChanged =
    next.summary !== current.summary ||
    JSON.stringify(next.product) !== JSON.stringify(current.product) ||
    JSON.stringify(next.engineering) !== JSON.stringify(record.issue.engineering ?? null);
  const rejected = status?.name?.toLowerCase() === names.rejected.toLowerCase();
  const decided = rejected || isAccepted(status?.name, names);

  // A new pusher alone is worth a rewrite (the footer lists everyone who pushed), but not a
  // "scope changed" comment on an accepted ticket: the scope didn't change.
  if ((textChanged || newPusher) && record.issue.createdByApp && !rejected) {
    if (canRewrite({ createdByApp: true, status: status?.name, statusCategoryKey: status?.categoryKey }, names)) {
      await updateIssueText(record.issueKey, { summary: next.summary, description: describeTicket(next, record) });
      record.issue = { ...record.issue, ...next };
    } else if (textChanged) {
      // Accepted already: tell the PM what changed instead of silently rewriting what they approved.
      await addComment(record.issueKey, `Ship-and-Tell: scope changed after new commits (up to ${record.headSha.slice(0, 7)}).\n${describeAsText(next.product, next.engineering) || next.summary}`);
      // Kept on the receipt too, so the agent can point out work that kept growing after acceptance.
      await appendReceiptHistory(record.issueKey, { type: 'scope-changed', at: new Date().toISOString() });
      // TODO: decide with the team whether a big scope change should send the ticket back to Proposed.
    }
  }

  // Keep a linked ticket's Product view current too (its description is left alone), until a PM
  // has decided: what was accepted is what gets written back to the requirements.
  if (!record.issue.createdByApp && !decided) record.issue.product = next.product;

  await updateReceipt(record.issueKey, {
    shipped: describeAsText(next.product, next.engineering) || null,
    product: record.issue.product,
    commitShas: record.commitShas,
    refinedAt: new Date().toISOString(),
    refinedAtSha: record.headSha,
  });
};

/**
 * PR raised: the PR shows up in the ticket's links, and the ticket moves to Proposed if the PR is
 * ready for review (or Blocked if it isn't). A PM's decision is never undone.
 */
const propose = async (record) => {
  await updateReceipt(record.issueKey, { pr: record.pr });
  await linkPr(record.issueKey, { owner: record.owner, repo: record.repo, ...record.pr });
  await setStartDate(record);
  await evaluateReadiness(record);
};

/**
 * The ticket's work started when its PR was created, so that's its start date. A nice-to-have:
 * a missing field or a screen without it is logged rather than failing the event.
 */
const setStartDate = async (record) => {
  const date = toJiraDate(record.pr.createdAt);
  if (!date) return;
  try {
    const result = await setStartDateIfEmpty(record.issueKey, date);
    console.log(`${record.issueKey} start date ${result.set ? `set to ${date}` : `not set: ${result.reason}`}`);
  } catch (error) {
    console.warn(`Could not set the start date on ${record.issueKey}: ${error.message}`);
  }
};

/**
 * CI finished or a review arrived. Only the branch's current head counts: results for an older
 * commit are ignored, since a newer push will be evaluated when its own CI reports back.
 */
const reEvaluate = async (key, headSha) => {
  const record = await getWork(key);
  if (!record?.issueKey || !record.pr || record.mergedAt) return;
  if (record.headSha !== headSha) {
    console.log(`Skipping readiness for ${key}: ${headSha.slice(0, 7)} is no longer the head`);
    return;
  }
  await evaluateReadiness(record);
};

/**
 * Read CI and reviews for the PR's head commit and move the ticket to Proposed or Blocked.
 * An already accepted ticket whose PR wasn't merged yet (e.g. CI was still running when the PM
 * accepted) is merged here once it's ready.
 */
const evaluateReadiness = async (record) => {
  const readiness = await checkReadiness(record);

  const status = await getStatusInfo(record.issueKey);
  if (isAccepted(status?.name, statusNames())) {
    // Only the commit the PM accepted is merged (see issueUpdated.js); anything else on an
    // accepted ticket waits for a person.
    if (readiness.state !== 'ready' || record.acceptedSha !== record.headSha) return;
    const result = await mergeAccepted(record, readiness);
    console.log(`${record.issueKey} accepted and ready: ${result.merged ? 'merged' : `not merged (${result.reason})`}`);
    return;
  }

  const target = decideReadyMove(readiness.state, status?.name, statusNames());
  console.log(`${record.issueKey} readiness: ${readiness.state} (${readiness.reason})${target ? ` → ${target}` : ''}`);
  if (!target) return;

  await moveTo(record.issueKey, target);
  // Say why on the ticket, so whoever picks it up knows what to fix. Jira only: GitHub shows
  // nothing beyond the neutral check.
  if (target === config.blockedStatus()) {
    await addComment(record.issueKey, `Ship-and-Tell: blocked. ${readiness.reason}.`);
    // Kept on the receipt too, so the agent can explain what slowed work down.
    await appendReceiptHistory(record.issueKey, { type: 'blocked', reason: readiness.reason, at: new Date().toISOString() });
  }
};

/**
 * Show the PR in Jira's own links section. A nice-to-have, so a failure (e.g. issue linking
 * turned off on the site) is logged rather than failing the whole event.
 */
export const linkPr = async (issueKey, pr, merged = false) => {
  try {
    await upsertRemoteLink(issueKey, buildPrRemoteLink(pr, merged));
  } catch (error) {
    console.warn(`Could not link ${pr.owner}/${pr.repo}#${pr.number} on ${issueKey}: ${error.message}`);
  }
};

/**
 * Transition by status name, logging (not failing) when the workflow has no such transition.
 * Does nothing if the ticket is already there (e.g. the workflow creates tickets In Progress).
 */
const moveTo = async (issueKey, statusName) => {
  const current = await getStatusInfo(issueKey);
  if (current?.name?.toLowerCase() === statusName.toLowerCase()) return;
  const moved = await transitionTo(issueKey, statusName);
  if (!moved) console.warn(`No transition to "${statusName}" available for ${issueKey}; check the project workflow`);
};

/** The ticket description: Product, Engineering, then where the work lives and who pushed it. */
const describeTicket = ({ product, engineering }, record) =>
  buildDescriptionDoc({ product, engineering, footer: buildSourceFooter(record) });

/** "feature/fix-login_redirect" → "fix login redirect", used if the model gives no summary. */
const humanise = (branch) => branch.split('/').pop().replace(/[-_]+/g, ' ').trim() || branch;

/** Accumulate Ship-and-Tell's own LLM usage across the draft and every refinement. */
const addUsage = (total = {}, usage = {}) => ({
  input_tokens: (total.input_tokens || 0) + (usage.input_tokens || 0),
  output_tokens: (total.output_tokens || 0) + (usage.output_tokens || 0),
  calls: (total.calls || 0) + 1,
});
