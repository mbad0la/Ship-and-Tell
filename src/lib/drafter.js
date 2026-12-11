import { chat } from '@forge/llm';
import { config } from './config';
import { buildDraftPrompt, buildRefinePrompt, parseDraft, parseRefinement } from './draft-parse';

/**
 * Ask Claude (via Forge LLMs) for the one Jira ticket that describes a branch's work, and keep
 * it up to date as more commits arrive.
 */

const DRAFT_PROMPT = `You write the single Jira ticket that describes the work on a git branch, for a team that codes
with AI agents. Every branch, and the pull request raised from it, has exactly one ticket. If one of the candidate
tickets clearly covers the same work, link it. Otherwise propose a new ticket that covers everything on the branch,
even if the work grew beyond its original goal. Never invent ticket keys that are not in the candidates.

Respond with JSON only, no prose, matching:
{"ticket":{"action":"link"|"create","existingKey":"ABC-1 (link only)","summary":"imperative, <80 chars (create only)",
"description":"what changed and why, 2-5 short lines (create only)","epicKey":"candidate epic key or null"}}`;

const REFINE_PROMPT = `You keep a Jira ticket in step with the git branch (and pull request, if any) it describes,
after new commits. Rewrite the ticket's summary and description so they describe everything the branch now does.
Keep the original intent recognisable and mention any work that was added since.

Respond with JSON only, no prose, matching:
{"ticket":{"summary":"imperative, <80 chars","description":"what changed and why, 2-5 short lines"}}`;

/** Send one system + user message to Claude and return the reply text and token usage. */
const ask = async (system, user) => {
  const response = await chat({
    model: config.llmModel(),
    max_completion_tokens: 2000,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  });
  const content = response.choices?.[0]?.message?.content;
  const text = Array.isArray(content) ? content.map((part) => part.text || '').join('') : content || '';
  return { text, usage: response.usage || {} };
};

/**
 * First push on a branch: link one existing ticket or propose a new one.
 * @param {{ branch: string, title?: string, body?: string }} work
 * @returns {Promise<{ ticket: object, usage: object }>} usage = tokens Ship-and-Tell itself spent.
 */
export const draftTicket = async ({ work, commits, files, candidates, fallbackSummary }) => {
  const { text, usage } = await ask(DRAFT_PROMPT, buildDraftPrompt({ work, commits, files, candidates }));
  // TODO: on a parse failure, retry once with the error message appended (see Forge LLMs error handling docs).
  return { ticket: parseDraft(text, candidates.map((c) => c.key), fallbackSummary), usage };
};

/**
 * Later pushes: refresh the ticket's summary and description to match the whole branch.
 * @param {{ key: string, summary: string, description: string }} ticket The ticket as last written.
 */
export const refineTicket = async ({ work, commits, files, ticket }) => {
  const { text, usage } = await ask(REFINE_PROMPT, buildRefinePrompt({ work, commits, files, ticket }));
  return { refined: parseRefinement(text), usage };
};
