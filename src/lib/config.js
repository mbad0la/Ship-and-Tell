/**
 * Runtime configuration. Each value comes from the admin page (Jira settings → Apps →
 * Ship-and-Tell, saved in the app's storage), else the Forge variable of the same name, else the
 * default here. See settings.js; entry points load the saved settings first (src/index.js).
 *
 * Forge variables can still be set per environment with the CLI. Encrypted values are prompted
 * for, never passed as arguments:
 *   forge variables set -e development --encrypt GITHUB_TOKEN
 *   forge variables set -e development --encrypt GITHUB_WEBHOOK_SECRET
 *   forge variables set -e development JIRA_PROJECT_KEY SHIP
 */
import { parseSpaceList, parseRepoSpaces } from './product-rules';
import { setting } from './settings';

const list = (value, fallback) =>
  (value || fallback)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

export const config = {
  githubToken: () => setting('GITHUB_TOKEN'),
  webhookSecret: () => setting('GITHUB_WEBHOOK_SECRET'),
  projectKey: () => setting('JIRA_PROJECT_KEY'),

  // Workflow status names: In Progress → Proposed → Accepted / Rejected. A branch's ticket is
  // In Progress while work happens, moves to Proposed when its PR is raised, and a PM (only)
  // moves it to Accepted or Rejected. Accepted is final: merging doesn't move the ticket.
  inProgressStatus: () => setting('IN_PROGRESS_STATUS') || 'In Progress',
  proposedStatus: () => setting('PROPOSED_STATUS') || 'Proposed',
  rejectedStatus: () => setting('REJECTED_STATUS') || 'Rejected',
  // Failing CI or a "Request changes" review parks the ticket here until the PR is reviewable again.
  blockedStatus: () => setting('BLOCKED_STATUS') || 'Blocked',
  // Statuses that let the PR merge. Anything else keeps the check pending.
  acceptedStatuses: () => list(setting('ACCEPTED_STATUSES'), 'Accepted'),
  issueType: () => setting('ISSUE_TYPE') || 'Task',
  // Date field set to the PR's creation date when a PR is raised. Found by name unless an id
  // (e.g. customfield_10015) is given, since custom field ids differ per site.
  startDateFieldName: () => setting('START_DATE_FIELD_NAME') || 'Start date',
  startDateFieldId: () => setting('START_DATE_FIELD_ID'),
  // How an accepted PR is merged: merge (a merge commit), squash or rebase.
  mergeMethod: () => setting('MERGE_METHOD') || 'merge',

  // Branches that never get a ticket (bots, release tooling). Comma-separated prefixes.
  ignoredBranchPrefixes: () => list(setting('IGNORED_BRANCH_PREFIXES'), 'dependabot/,renovate/'),

  // Confluence spaces holding the team's broad product requirements. Claude relates each change to
  // them in the ticket's Product section. Unset: tickets are written without requirement tags.
  //   CONFLUENCE_SPACE_KEYS  default spaces, comma-separated; "KEY:<page id>" limits a space to
  //                          that page and the pages under it, e.g. "TT,DESIGN:240"
  //   REQUIREMENTS_BY_REPO   spaces per repo, overriding the defaults for that repo, e.g.
  //                          "ticker-tape=TT,DESIGN:240; mbad0la/Ship-and-Tell=SAT"
  // The single-space CONFLUENCE_SPACE_KEY (+ REQUIREMENTS_ROOT_PAGE_ID) still works.
  requirementSpaces: () => ({
    defaults: parseSpaceList(
      setting('CONFLUENCE_SPACE_KEYS') ||
        (setting('CONFLUENCE_SPACE_KEY')
          ? `${setting('CONFLUENCE_SPACE_KEY')}${setting('REQUIREMENTS_ROOT_PAGE_ID') ? `:${setting('REQUIREMENTS_ROOT_PAGE_ID')}` : ''}`
          : ''),
    ),
    byRepo: parseRepoSpaces(setting('REQUIREMENTS_BY_REPO')),
  }),
  // Repos that must be tested when another repo ships: "upstream=downstream1,downstream2; …".
  // Each downstream repo gets a test ticket that blocks the shipped ticket (see downstream.js).
  downstreamRepos: () => setting('DOWNSTREAM_REPOS') || '',
  // Model used to draft tickets. Forge LLMs lists the supported IDs.
  llmModel: () => setting('LLM_MODEL') || 'claude-sonnet-5-5',
};

/** The workflow status names, in the shape the pure rule helpers expect. */
export const statusNames = () => ({
  inProgress: config.inProgressStatus(),
  proposed: config.proposedStatus(),
  rejected: config.rejectedStatus(),
  blocked: config.blockedStatus(),
  accepted: config.acceptedStatuses(),
});

/**
 * Commit status context shown on the GitHub PR and used in branch protection.
 * Deliberately generic, like the status descriptions (see gate-rules.js): PRs on public repos
 * are visible to anyone, and the check shouldn't reveal how the approval works.
 */
export const STATUS_CONTEXT = 'review/approval';

/** Jira issue property that holds the receipt shown in the panel and read by Rovo. */
export const RECEIPT_PROPERTY = 'ship-and-tell-receipt';

/** Jira issue property holding the downstream check: { checkedAt, heads, blockers, failed }. */
export const DOWNSTREAM_PROPERTY = 'ship-and-tell-downstream-check';

/** Extra label on downstream test tickets. */
export const DOWNSTREAM_LABEL = 'downstream-test';

/** Label added to every ticket the app creates, so they're easy to filter on boards. */
export const PROPOSED_LABEL = 'ship-and-tell';
