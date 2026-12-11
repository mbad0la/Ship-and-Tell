import { kvs } from '@forge/kvs';
import { encodeBranch } from './work-rules';

/**
 * Forge KVS records. The unit of work is a branch: it gets one ticket on its first push, and
 * the PR raised from it carries the same ticket.
 *
 *   work:<owner>:<repo>:<branch, base64url>  → { owner, repo, branch, baseBranch, issueKey,
 *       issue: { createdByApp, summary, description }, headSha, commitShas, drafterUsage,
 *       pr: { number, url, title } | null, mergedAt }
 *   pr:<owner>:<repo>:<number>               → work key   (lookup for PR events)
 *   issue:<KEY>                              → [work key, ...]   (lookup for Jira status changes)
 *
 * KVS keys can't contain "/" and similar characters, so the branch name is base64url-encoded.
 */

export const workKey = (owner, repo, branch) => `work:${owner}:${repo}:${encodeBranch(branch)}`;
const prIndexKey = (owner, repo, number) => `pr:${owner}:${repo}:${number}`;

export const getWork = (key) => kvs.get(key);

export const saveWork = async (key, record) => {
  await kvs.set(key, record);
  if (record.pr) await kvs.set(prIndexKey(record.owner, record.repo, record.pr.number), key);
  if (!record.issueKey) return;

  // Keep the reverse index in step so a status change on the ticket can find its work.
  // TODO: this read-modify-write can race if two branches link the same ticket at the same
  // moment; move to a KVS transaction or custom entity if that matters beyond the demo.
  const indexKey = `issue:${record.issueKey}`;
  const keys = (await kvs.get(indexKey)) || [];
  if (!keys.includes(key)) await kvs.set(indexKey, [...keys, key]);
};

/** The work record for a PR, or null if Ship-and-Tell hasn't seen it. */
export const getWorkForPr = async (owner, repo, number) => {
  const key = await kvs.get(prIndexKey(owner, repo, number));
  // Older versions stored a whole PR record here rather than a work key; treat those as unknown.
  return typeof key === 'string' ? { key, record: await kvs.get(key) } : null;
};

/** All work keys whose ticket is this issue. */
export const getWorkKeysForIssue = async (issueKey) => (await kvs.get(`issue:${issueKey}`)) || [];
