import { Queue } from '@forge/events';
import { config } from '../lib/config';
import { verifyGithubSignature, getHeader } from '../lib/signature';

const reconcileQueue = new Queue({ key: 'reconcile-pr' });
const finaliseQueue = new Queue({ key: 'finalise-pr' });

// PR actions that may draft or refine tickets. The consumer decides which (see chooseMode):
// tickets are drafted only when a PR is raised, and later pushes refine those same tickets.
const RECONCILE_ACTIONS = ['opened', 'reopened', 'synchronize', 'ready_for_review'];

/**
 * Web trigger for GitHub's `pull_request` webhook.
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

  if (getHeader(request.headers, 'x-github-event') !== 'pull_request') {
    return { outputKey: 'ignored' }; // e.g. GitHub's initial "ping" event
  }

  const event = JSON.parse(request.body);
  const pr = event.pull_request;
  const body = {
    owner: event.repository.owner.login,
    repo: event.repository.name,
    number: pr.number,
    headSha: pr.head.sha,
    title: pr.title,
    body: (pr.body || '').slice(0, 2000),
    branch: pr.head.ref, // may already name the ticket, e.g. SHIP-12-fix-login
    url: pr.html_url,
    action: event.action,
    deliveryId: getHeader(request.headers, 'x-github-delivery'),
  };

  // Draft PRs aren't "raised" yet; they're picked up when marked ready_for_review.
  if (RECONCILE_ACTIONS.includes(event.action) && !pr.draft) {
    // Concurrency key per PR so two quick pushes can't update its tickets at the same time.
    await reconcileQueue.push({ body, concurrency: { key: `${body.owner}-${body.repo}-${body.number}`, limit: 1 } });
    return { outputKey: 'accepted' };
  }

  if (event.action === 'closed' && pr.merged) {
    await finaliseQueue.push({ body });
    return { outputKey: 'accepted' };
  }

  return { outputKey: 'ignored' };
};
