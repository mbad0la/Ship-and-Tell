import { Queue, TooManyEventsError, PayloadTooBigError, InvalidPushSettingsError, InvalidQueueNameError } from '@forge/events';
import { config } from '../lib/config';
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
  // The owner is read from the (still unverified) body only to choose which secret to check
  // against. A forged owner gains nothing: the signature must still match that owner's secret,
  // and nothing else in the body is used until it does.
  let event;
  try {
    event = JSON.parse(request.body);
  } catch {
    console.warn('Rejected webhook with a body that is not JSON');
    return { outputKey: 'unauthorized' };
  }
  const owner = event.repository?.owner?.login || event.repository?.owner?.name;
  const repo = event.repository?.name;

  const signature = getHeader(request.headers, 'x-hub-signature-256');
  if (!verifyGithubSignature(request.body, signature, config.webhookSecret(owner))) {
    console.warn('Rejected webhook with missing or invalid signature');
    return { outputKey: 'unauthorized' };
  }

  const eventName = getHeader(request.headers, 'x-github-event');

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
        pr: { number: pr.number, url: pr.html_url, title: pr.title, body: (pr.body || '').slice(0, 2000) },
      });
      return { outputKey: 'accepted' };
    }

    if (event.action === 'closed' && pr.merged) {
      await enqueue(() => finaliseQueue.push({ body: { owner, repo, number: pr.number } }));
      return { outputKey: 'accepted' };
    }
    // TODO: a PR closed without merging leaves its ticket in Proposed; decide what should happen.
  }

  return { outputKey: 'ignored' }; // e.g. GitHub's "ping", or PR events handled elsewhere
};

/**
 * Queue branch work. Events for the same branch run one at a time, so a push and a PR opened
 * moments later can't both create a ticket.
 */
const pushWork = (body) =>
  enqueue(() => workQueue.push({ body, concurrency: { key: encodeBranch(`${body.owner}/${body.repo}/${body.branch}`), limit: 1 } }));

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
