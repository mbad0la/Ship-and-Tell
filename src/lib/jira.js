import api, { route } from '@forge/api';
import { config, RECEIPT_PROPERTY, PROPOSED_LABEL } from './config';
import { addHistoryEvent } from './retro-rules';

/**
 * Jira REST helpers. Everything here runs in the background (queue consumers, triggers),
 * where there is no user, so calls are made as the app.
 */

const jira = async (path, options = {}) => {
  const response = await api.asApp().requestJira(path, {
    ...options,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...options.headers },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Jira request failed: ${response.status} ${await response.text()}`);
  // Some writes (e.g. setting an issue property) return 200/201 with an empty body, so only
  // parse when there's something to parse.
  const text = await response.text();
  return text ? JSON.parse(text) : null;
};

/** Plain text → minimal Atlassian Document Format, one paragraph per line. */
const toAdf = (text = '') => ({
  type: 'doc',
  version: 1,
  content: text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => ({ type: 'paragraph', content: [{ type: 'text', text: line }] })),
});

/** A description is either plain text or an ADF document already (see buildDescriptionDoc). */
const asDoc = (description) => (typeof description === 'string' ? toAdf(description) : description);

/**
 * Create a ticket in the workflow's initial status. Callers then move it to In Progress.
 * @returns {Promise<string>} The new issue key.
 */
export const createIssue = async ({ summary, description, epicKey, labels = [] }) => {
  const created = await jira(route`/rest/api/3/issue`, {
    method: 'POST',
    body: JSON.stringify({
      fields: {
        project: { key: config.projectKey() },
        issuetype: { name: config.issueType() },
        summary: summary.slice(0, 255),
        description: asDoc(description),
        labels: [PROPOSED_LABEL, ...labels],
        ...(epicKey ? { parent: { key: epicKey } } : {}),
      },
    }),
  });
  return created.key;
};

/** A ticket's summary, or null if it doesn't exist (or the app can't see it). */
export const getIssueSummary = async (issueKey) => {
  const issue = await jira(route`/rest/api/3/issue/${issueKey}?fields=summary`);
  return issue ? issue.fields.summary : null;
};

/** The ticket's assignee's account id, or null when it's unassigned (or missing). */
export const getAssigneeId = async (issueKey) => {
  const issue = await jira(route`/rest/api/3/issue/${issueKey}?fields=assignee`);
  return issue?.fields?.assignee?.accountId || null;
};

/** Assign the ticket. Jira refuses accounts that can't be assigned issues in the project. */
export const assignIssue = (issueKey, accountId) =>
  jira(route`/rest/api/3/issue/${issueKey}/assignee`, { method: 'PUT', body: JSON.stringify({ accountId }) });

/** Rewrite a ticket's summary and description (plain text or ADF), while it's still Proposed. */
export const updateIssueText = async (issueKey, { summary, description }) => {
  await jira(route`/rest/api/3/issue/${issueKey}`, {
    method: 'PUT',
    body: JSON.stringify({
      fields: {
        ...(summary ? { summary: summary.slice(0, 255) } : {}),
        ...(description ? { description: asDoc(description) } : {}),
      },
    }),
  });
};

/** Add a plain-text comment to a ticket. */
export const addComment = async (issueKey, text) => {
  await jira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    body: JSON.stringify({ body: toAdf(text) }),
  });
};

/**
 * Find existing open issues that might already cover this work, so the LLM can link
 * instead of creating duplicates.
 * TODO: improve recall — search per proposed summary, include epics, or use Teamwork Graph.
 */
export const findCandidateIssues = async (text) => {
  // Strip characters that break JQL text search and keep it short.
  const terms = text.replace(/["\\~*?^(){}[\]:!+-]/g, ' ').trim().slice(0, 200);
  if (!terms) return [];
  const jql = `project = "${config.projectKey()}" AND statusCategory != Done AND text ~ "${terms}" ORDER BY updated DESC`;
  const result = await jira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    body: JSON.stringify({ jql, maxResults: 15, fields: ['summary', 'status', 'issuetype', 'parent'] }),
  });
  return (result?.issues || []).map((issue) => ({
    key: issue.key,
    summary: issue.fields.summary,
    status: issue.fields.status?.name,
    type: issue.fields.issuetype?.name,
    parent: issue.fields.parent?.key,
  }));
};

/** A ticket's status name and status category key ("new", "indeterminate" or "done"), or null if missing. */
export const getStatusInfo = async (issueKey) => {
  const issue = await jira(route`/rest/api/3/issue/${issueKey}?fields=status`);
  if (!issue) return null;
  return { name: issue.fields.status?.name, categoryKey: issue.fields.status?.statusCategory?.key };
};

/** Current status name of each issue, keyed by issue key. Missing issues map to null. */
export const getStatuses = async (issueKeys) => {
  if (issueKeys.length === 0) return {};
  const result = await jira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    body: JSON.stringify({ jql: `key in (${issueKeys.join(',')})`, maxResults: issueKeys.length, fields: ['status'] }),
  });
  const statuses = Object.fromEntries(issueKeys.map((key) => [key, null]));
  for (const issue of result?.issues || []) statuses[issue.key] = issue.fields.status?.name;
  return statuses;
};

/** Move an issue to the status with this name, if a transition to it exists. Returns true if moved. */
export const transitionTo = async (issueKey, statusName) => {
  const { transitions = [] } = (await jira(route`/rest/api/3/issue/${issueKey}/transitions`)) || {};
  const transition = transitions.find((t) => t.to?.name?.toLowerCase() === statusName.toLowerCase());
  if (!transition) return false;
  await jira(route`/rest/api/3/issue/${issueKey}/transitions`, {
    method: 'POST',
    body: JSON.stringify({ transition: { id: transition.id } }),
  });
  return true;
};

/** Create or update a remote link on the ticket (matched by the link's `globalId`). */
export const upsertRemoteLink = async (issueKey, link) => {
  await jira(route`/rest/api/3/issue/${issueKey}/remotelink`, { method: 'POST', body: JSON.stringify(link) });
};

export const getReceipt = (issueKey) =>
  jira(route`/rest/api/3/issue/${issueKey}/properties/${RECEIPT_PROPERTY}`).then((p) => p?.value || null);

/** Merge `patch` into the issue's receipt property. */
export const updateReceipt = async (issueKey, patch) => {
  const current = (await getReceipt(issueKey)) || {};
  await jira(route`/rest/api/3/issue/${issueKey}/properties/${RECEIPT_PROPERTY}`, {
    method: 'PUT',
    body: JSON.stringify({ ...current, ...patch, updatedAt: new Date().toISOString() }),
  });
};

/**
 * Id of the start date field: the configured id, or the date field with the configured name
 * (custom field ids differ per site). Null if there's no such field.
 */
export const findStartDateField = async () => {
  if (config.startDateFieldId()) return config.startDateFieldId();
  const name = config.startDateFieldName().toLowerCase();
  const fields = (await jira(route`/rest/api/3/field`)) || [];
  return fields.find((field) => field.name?.toLowerCase() === name && field.schema?.type === 'date')?.id ?? null;
};

/**
 * Set the ticket's start date, unless it already has one: a date someone chose by hand wins.
 * @param {string} date Jira date, e.g. "2026-12-19".
 * @returns {Promise<{ set: boolean, reason?: string }>}
 */
export const setStartDateIfEmpty = async (issueKey, date) => {
  const fieldId = await findStartDateField();
  if (!fieldId) return { set: false, reason: `no date field named "${config.startDateFieldName()}"` };
  const issue = await jira(route`/rest/api/3/issue/${issueKey}?fields=${fieldId}`);
  if (issue?.fields?.[fieldId]) return { set: false, reason: 'already set' };
  await jira(route`/rest/api/3/issue/${issueKey}`, { method: 'PUT', body: JSON.stringify({ fields: { [fieldId]: date } }) });
  return { set: true };
};

/**
 * Add a review event (blocked, accepted, rejected, scope changed) to the ticket's receipt.
 * See addHistoryEvent for the event shapes.
 */
export const appendReceiptHistory = async (issueKey, event) => {
  const current = (await getReceipt(issueKey)) || {};
  await updateReceipt(issueKey, { history: addHistoryEvent(current.history, event) });
};

/** The ticket's most recent comments, newest first (used for the note on a PM's decision). */
export const getRecentComments = async (issueKey, max = 10) => {
  const result = await jira(route`/rest/api/3/issue/${issueKey}/comment?orderBy=-created&maxResults=${max}`);
  return result?.comments || [];
};

/** An issue property's value, or null when it isn't set. */
export const getIssueProperty = (issueKey, property) =>
  jira(route`/rest/api/3/issue/${issueKey}/properties/${property}`).then((p) => p?.value ?? null);

/** Replace an issue property's value. */
export const setIssueProperty = (issueKey, property, value) =>
  jira(route`/rest/api/3/issue/${issueKey}/properties/${property}`, { method: 'PUT', body: JSON.stringify(value) });

/** Link two tickets so that `blockerKey` blocks `blockedKey` (Jira's built-in "Blocks" link type). */
export const linkBlocks = (blockerKey, blockedKey) =>
  jira(route`/rest/api/3/issueLink`, {
    method: 'POST',
    // Jira shows the inward issue as the one that "blocks" and the outward one as "is blocked by"
    // (checked on the site: the reverse made the shipped ticket read "blocks" its own test).
    body: JSON.stringify({ type: { name: 'Blocks' }, inwardIssue: { key: blockerKey }, outwardIssue: { key: blockedKey } }),
  });

/** Each ticket's status name and category key ("new", "indeterminate", "done"); null for missing tickets. */
export const getStatusCategories = async (issueKeys) => {
  if (issueKeys.length === 0) return {};
  const result = await jira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    body: JSON.stringify({ jql: `key in (${issueKeys.join(',')})`, maxResults: issueKeys.length, fields: ['status'] }),
  });
  const categories = Object.fromEntries(issueKeys.map((key) => [key, null]));
  for (const issue of result?.issues || []) {
    categories[issue.key] = { status: issue.fields.status?.name ?? null, category: issue.fields.status?.statusCategory?.key ?? null };
  }
  return categories;
};

/** A status's name from its id (workflow validators are given ids). */
export const getStatusName = async (statusId) => (await jira(route`/rest/api/3/status/${statusId}`))?.name ?? null;
