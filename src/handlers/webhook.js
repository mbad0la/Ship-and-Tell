import { Queue, TooManyEventsError, PayloadTooBigError, InvalidPushSettingsError, InvalidQueueNameError } from '@forge/events';
import { config, STATUS_CONTEXT } from '../lib/config';
import { withRetry } from '../lib/retry';
import { verifyGithubSignature, getHeader } from '../lib/signature';
import { shouldTrackPush, encodeBranch } from '../lib/work-rules';

const workQueue = new Queue({ key: 'branch-work' });
const finaliseQueue = new Queue({ key: 'finalise-pr' });

// A draft PR marked ready, or a PR opened/reopened ready for review, is "raised": its ticket
// moves to Proposed. Pushes to the PR's branch arrive as `push` events, so `synchronize`
// (GitHub's PR-level echo of the same push) is ignored to avoid doing the work twice.
const RAISED_ACTIONS = ['opened', 'reopened', 'ready_for_review'];

/**
 * Web trigger for GitHub's `push` and `pull_request` webhooks.
 *
 * Must answer quickly (GitHub times out after 10s), so it only verifies the signature and
 * hands work to a queue. Responses map to the static `outputs` declared in the manifest.
 */
export const githubWebhook = async (request) => {
  const signature = getHeader(request.headers, 'x-hub-signature-256');
  if (!verifyGithubSignature(request.body, signature, config.webhookSecret())) {
    console.warn('Rejected webhook with missing or invalid signature');
    return { outputKey: 'unauthorized' };
  }

  const eventName = getHeader(request.headers, 'x-github-event');
  const event = JSON.parse(request.body);
  const owner = event.repository?.owner?.login || event.repository?.owner?.name;
  const repo = event.repository?.name;

  if (eventName === 'push') {
    const decision = shouldTrackPush({
      ref: event.ref,
      deleted: event.deleted,
      defaultBranch: event.repository.default_branch,
      senderType: event.sender?.type,
      commitCount: event.commits?.length || 0,
      ignoredPrefixes: config.ignoredBranchPrefixes(),
    });
    if (!decision.track) {
      console.log(`Ignoring push to ${owner}/${repo} ${event.ref}: ${decision.reason}`);
      // TODO: when a branch with a ticket but no PR is deleted, comment on the ticket (abandoned work).
      return { outputKey: 'ignored' };
    }
    await pushWork({
      kind: 'push',
      owner,
      repo,
      branch: decision.branch,
      baseBranch: event.repository.default_branch,
      headSha: event.after,
      // The GitHub account that pushed; shown on the ticket because its reporter is the app.
      pushedBy: event.sender?.login,
      // Matched to an Atlassian account so the Teamwork Graph can be read as the pusher (see graph.js).
      pusherEmail: event.pusher?.email,
    });
    return { outputKey: 'accepted' };
  }

  if (eventName === 'pull_request') {
    const pr = event.pull_request;

    if (pr.head.repo?.full_name !== pr.base.repo?.full_name) {
      // TODO: support PRs from forks (their branches live in another repository).
      console.log(`Ignoring PR ${owner}/${repo}#${pr.number} from a fork`);
      return { outputKey: 'ignored' };
    }

    if (RAISED_ACTIONS.includes(event.action) && !pr.draft) {
      await pushWork({
        kind: 'pr-raised',
        owner,
        repo,
        branch: pr.head.ref,
        baseBranch: pr.base.ref,
        headSha: pr.head.sha,
        // A PR can be the first event we see for a branch; credit its author until pushes arrive.
        pushedBy: pr.user?.login,
        pr: { number: pr.number, url: pr.html_url, title: pr.title, body: (pr.body || '').slice(0, 2000), createdAt: pr.created_at },
      });
      return { outputKey: 'accepted' };
    }

    if (event.action === 'closed' && pr.merged) {
      await enqueue(() => finaliseQueue.push({ body: { owner, repo, number: pr.number } }));
      return { outputKey: 'accepted' };
    }
    // TODO: a PR closed without merging leaves its ticket in Proposed; decide what should happen.
  }

  // CI results and reviews decide whether the ticket is ready for a PM (Proposed) or Blocked.
  // Each only queues a re-evaluation of the branch; the worker reads the current state from GitHub.
  if (eventName === 'pull_request_review' && ['submitted', 'dismissed'].includes(event.action)) {
    const pr = event.pull_request;
    if (pr.head.repo?.full_name !== pr.base.repo?.full_name) return { outputKey: 'ignored' }; // forks: see above
    await pushWork({ kind: 'evaluate', owner, repo, branch: pr.head.ref, headSha: pr.head.sha });
    return { outputKey: 'accepted' };
  }

  if (eventName === 'check_suite' && event.action === 'completed' && event.check_suite?.head_branch) {
    await pushWork({ kind: 'evaluate', owner, repo, branch: event.check_suite.head_branch, headSha: event.check_suite.head_sha });
    return { outputKey: 'accepted' };
  }

  // The same signal for webhooks subscribed to "Workflow runs" rather than "Check suites".
  if (eventName === 'workflow_run' && event.action === 'completed' && event.workflow_run?.head_branch) {
    await pushWork({ kind: 'evaluate', owner, repo, branch: event.workflow_run.head_branch, headSha: event.workflow_run.head_sha });
    return { outputKey: 'accepted' };
  }

  // Older CI integrations report commit statuses. Our own review/approval status is skipped, or
  // every gate update would trigger another evaluation.
  if (eventName === 'status' && event.context !== STATUS_CONTEXT && event.state !== 'pending') {
    const branches = (event.branches || []).filter((branch) => branch.commit?.sha === event.sha);
    for (const branch of branches) await pushWork({ kind: 'evaluate', owner, repo, branch: branch.name, headSha: event.sha });
    return { outputKey: branches.length > 0 ? 'accepted' : 'ignored' };
  }

  return { outputKey: 'ignored' }; // e.g. GitHub's "ping", or PR events handled elsewhere
};

/**
 * Queue branch work. Events for the same branch run one at a time, so a push and a PR opened
 * moments later can't both create a ticket.
 */
const pushWork = async (body) => {
  const key = encodeBranch(`${body.owner}/${body.repo}/${body.branch}`);
  try {
    return await enqueue(() => workQueue.push({ body, concurrency: { key, limit: 1 } }));
  } catch (error) {
    // Forge has rejected some events with a bare "400 Bad Request". Log what was being queued
    // (never the pusher's email) so the failing shape can be identified.
    const { pusherEmail, ...shown } = body;
    console.error(`Could not queue ${body.kind} for ${body.owner}/${body.repo} branch ${body.branch}: ` +
      `${error.message} (code ${error.errorCode ?? 'none'}, details ${JSON.stringify(error.details ?? null)}); ` +
      `key length ${key.length}, body ${JSON.stringify(shown).length} chars, fields ${Object.keys(body).join(',')}`);
    throw error;
  }
};

// Errors caused by the event itself: retrying would fail the same way.
const PERMANENT_ERRORS = [TooManyEventsError, PayloadTooBigError, InvalidPushSettingsError, InvalidQueueNameError];

/**
 * Queue with a couple of quick retries. Queueing has failed transiently (seen right after a
 * deploy), and GitHub won't redeliver a failed webhook by itself, so the work would be lost.
 */
const enqueue = (push) =>
  withRetry(push, {
    shouldRetry: (error) => !PERMANENT_ERRORS.some((type) => error instanceof type),
    onRetry: (error, attempt) => console.warn(`Queueing failed (${error.message}); retry ${attempt}`),
  });
