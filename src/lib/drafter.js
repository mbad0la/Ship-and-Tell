import { chat } from '@forge/llm';
import { config } from './config';
import { buildDraftPrompt, buildRefinePrompt, parseDraft, parseRefinement } from './draft-parse';
import { buildRequirementsContext } from './product-rules';

/**
 * Ask Claude (via Forge LLMs) for the one Jira ticket that describes a branch's work, and keep
 * it up to date as more commits arrive. Each call also writes the ticket's Product view, relating
 * the change to the team's product requirements, so there's still one call per push.
 */

// The ticket's shape, shared by drafting and refining. Product comes first on the ticket: it's what
// the PM reads when deciding whether to accept.
const TICKET_SHAPE = `"summary":"imperative, <80 chars",
"product":{
  "userImpact":"1-2 plain sentences on what changes for users. No file, function or code names.",
  "behaviours":[{"text":"When <situation>, <what the product now does>: one line, at most 20 words","requirementId":"id of the requirement this relates to, or null if no requirement covers it"}],
  "related":[{"requirementId":"id","relation":"one line on how this change relates to that requirement, quoting it briefly"}],
  "risks":["only what the diff shows: changed defaults, breaking changes, data or migrations, side effects users will notice"]
},
"engineering":["what the code does: 2-5 lines, each at most 25 words"]`;

const PRODUCT_RULES = `The input's "requirements" are the team's broad product requirements (Confluence pages, possibly from
several spaces, most related to this change first). They are not specs of this change: work out yourself how the
change relates to them.
- Keep every line short and plain: a PM scans these on a board. Say what users experience, not how it's built;
  leave mechanics (spaces, limits, file names, field names) to engineering.
- behaviours: up to 5 user-visible behaviours this branch adds or changes. Empty list for changes users can't see
  (refactors, tooling, tests). Tag each with the requirement it serves, or null if none covers it.
- related: up to 3 requirements this change delivers, touches or works against. Empty if none relate.
- risks: up to 3, each at most 25 words, empty if there is nothing worth a PM's attention.
- Only use requirement ids from "requirements". If "requirements" is empty, use null for every requirementId and
  an empty "related" list.
- Never claim tests pass or that anything was verified: you only see the code.`;

const DRAFT_PROMPT = `You write the single Jira ticket that describes the work on a git branch, for a team that codes
with AI agents. Every branch, and the pull request raised from it, has exactly one ticket. If one of the candidate
tickets clearly covers the same work, link it. Otherwise propose a new ticket that covers everything on the branch,
even if the work grew beyond its original goal. Never invent ticket keys that are not in the candidates.

${PRODUCT_RULES}

Respond with JSON only, no prose, matching:
{"ticket":{"action":"link"|"create","existingKey":"ABC-1 (link only)",
${TICKET_SHAPE} (create only),
"epicKey":"candidate epic key or null"}}`;

const REFINE_PROMPT = `You keep a Jira ticket in step with the git branch (and pull request, if any) it describes,
after new commits. Rewrite the ticket so it describes everything the branch now does. Keep the original intent
recognisable and mention any work that was added since.

${PRODUCT_RULES}

Respond with JSON only, no prose, matching:
{"ticket":{${TICKET_SHAPE}}}`;

/** Send one system + user message to Claude and return the reply text and token usage. */
const ask = async (system, user) => {
  const response = await chat({
    model: config.llmModel(),
    max_completion_tokens: 3000,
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
export const draftTicket = async ({ work, commits, files, candidates, fallbackSummary, requirements = [] }) => {
  const prompt = buildDraftPrompt({ work, commits, files, candidates, requirements: buildRequirementsContext(requirements) });
  const { text, usage } = await ask(DRAFT_PROMPT, prompt);
  // TODO: on a parse failure, retry once with the error message appended (see Forge LLMs error handling docs).
  return { ticket: parseDraft(text, candidates.map((c) => c.key), fallbackSummary, requirements), usage };
};

/**
 * Later pushes: refresh the ticket's summary, Product view and Engineering to match the whole branch.
 * @param {{ key: string, summary: string, product?: object, engineering?: string[] }} ticket The ticket as last written.
 * @param {{ id: string, title: string, url: string, text: string }[]} [requirements]
 */
export const refineTicket = async ({ work, commits, files, ticket, requirements = [] }) => {
  const prompt = buildRefinePrompt({ work, commits, files, ticket, requirements: buildRequirementsContext(requirements) });
  const { text, usage } = await ask(REFINE_PROMPT, prompt);
  return { refined: parseRefinement(text, requirements), usage };
};
