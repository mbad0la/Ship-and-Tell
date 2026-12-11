# Ship-and-Tell

A Forge app for Jira that creates tickets from your pull requests instead of making you create them first.
Built for Codegeist 2026.

With AI coding agents, work moves faster than the ticket ceremony around it, and a branch that started as a
bug fix often turns into a refactor. Ship-and-Tell works the other way round. **Every PR has exactly one ticket:**

1. **A PR is raised** (opened, or a draft marked ready for review) and gets its ticket:
   - if the branch name or PR title contains a project key (e.g. `SHIP-12-fix-login`), that ticket is linked;
   - otherwise Claude (via Forge LLMs) reads the commits and diff and either links one open ticket that clearly
     covers the work, or creates a new ticket in a **Proposed** status.

   This is the only time a ticket is created. **Every later push to the same PR refines that ticket** so it describes
   the whole PR. While it's still Proposed, its summary and description are rewritten; once a PM has accepted it, its
   fields are left alone and a comment describes how the scope changed. Rejected tickets, and tickets that existed
   before the PR, are never rewritten.
2. **The PR is blocked.** The `ship-and-tell/tickets-accepted` commit status is `pending` until a PM accepts the ticket.
3. **A PM accepts or rejects** by moving the ticket on the board. The commit status updates automatically, so the merge
   button turns green, or the check fails if the ticket is rejected (until the PM moves it back to Proposed).
4. **On merge**, the ticket moves to Done, and the AI usage from the PR's commit trailers (model, tokens, cost, turns)
   is attached to it. A ticket can be shared by several PRs (e.g. a follow-up fix); usage is kept per PR and totalled.
5. **At the retro**, the *Ship-and-Tell Retro* Rovo agent summarises planned vs emergent work, AI cost and drift, for a
   sprint (Scrum) or the last N days (Kanban, 14 by default).

## How it fits together

| Piece | Where |
| --- | --- |
| GitHub `pull_request` webhook → web trigger (HMAC-verified) | `src/handlers/webhook.js` |
| Find or draft the PR's ticket when it's raised, refine it on later pushes (queue consumer, 900s timeout) | `src/handlers/reconcile.js`, `src/lib/drafter.js` |
| Merge gate: ticket status → GitHub commit status | `src/lib/gate.js`, `src/handlers/issueUpdated.js` |
| On merge: usage from commit trailers, transition to Done | `src/handlers/finalise.js`, `src/lib/trailers.js` |
| Issue panel (UI Kit) | `src/frontend/index.jsx`, `src/handlers/resolver.js` |
| Rovo retro agent + action | `manifest.yml`, `src/handlers/rovo.js` |
| PR ↔ issue links (Forge KVS) | `src/lib/store.js` |
| Per-ticket receipt (Jira issue property `ship-and-tell-receipt`) | `src/lib/jira.js` |
| Commit trailer hooks for the coding repo | `tools/ai-trailers/` |

## Setup

### 1. Jira project

- Create a project (for example key `SHIP`) whose workflow has the statuses **Proposed** (initial), **Accepted**, **Rejected**, and **Done**.
- Restrict the *Proposed → Accepted* and *Proposed → Rejected* transitions to a PM project role
  (workflow condition: "User is in project role"). This is the authorisation step; the app doesn't need its own.
- Add a **Proposed** column to the board so PMs can see what's waiting for them.

### 2. Deploy and configure the app

```sh
npm install
forge deploy -e development
forge install -e development            # choose Jira and your site

forge variables set -e development JIRA_PROJECT_KEY SHIP
# Encrypted values can't be passed as arguments: omit the value and the CLI prompts for it.
# GITHUB_TOKEN: fine-grained token for the demo repo with Commit statuses RW, Pull requests R, Contents R.
forge variables set -e development --encrypt GITHUB_TOKEN
forge variables set -e development --encrypt GITHUB_WEBHOOK_SECRET
# Or generate the webhook secret, copy it to the clipboard for GitHub, and pipe it in without displaying it (macOS):
#   openssl rand -hex 32 | tee >(pbcopy) | forge variables set -e development --encrypt --read-secret-value GITHUB_WEBHOOK_SECRET
forge deploy -e development             # variables take effect on the next deploy

forge webtrigger                        # copy the github-webhook URL
```

Optional variables: `PROPOSED_STATUS`, `REJECTED_STATUS`, `DONE_STATUS`, `ISSUE_TYPE`, `LLM_MODEL`
(defaults are in `src/lib/config.js`).

### 3. GitHub repository

- **Settings → Webhooks:** payload URL = the web trigger URL, content type `application/json`, secret = `GITHUB_WEBHOOK_SECRET`,
  events: *Pull requests* only.
- **Settings → Branches:** protect `main`, require the status check `ship-and-tell/tickets-accepted`.

> **Private repositories:** everything works on a private repo (webhooks, drafting, refinement, and the commit status on the PR),
> but **making the check required** needs GitHub Pro, Team or Enterprise for private repos. On a free personal account the
> check is still shown, but it is advisory: the merge button won't be blocked. Use a public repo or a paid plan if the
> merge gate needs to be enforced.

### 4. AI usage trailers (in the repo you code in)

```sh
cp tools/ai-trailers/prepare-commit-msg <repo>/.git/hooks/ && chmod +x <repo>/.git/hooks/prepare-commit-msg
```

Then register `tools/ai-trailers/record-usage.js` as a Claude Code **Stop** hook. It's a stub for now; see the TODO at the top of that file.
Commits get trailers like:

```
AI-Model: claude-sonnet-5-5
AI-Tokens: 184000
AI-Cost: 1.42
AI-Turns: 23
```

## Development

```sh
npm test        # unit tests for signature checks, trailers, gate rules and LLM reply parsing
forge lint
forge tunnel    # run functions locally against your site
forge logs -e development
```

## Status: scaffold

The main flow is wired up from end to end. Open TODOs are marked in the code (`grep -rn TODO src tools`):

- Real usage parsing in the Claude Code hook (`tools/ai-trailers/record-usage.js`)
- Retry once if the LLM's JSON doesn't parse
- Decide whether a big scope change on an accepted ticket should send it back to Proposed
- Detect drift (planned vs shipped) and show it on the panel
- Better matching of existing tickets (Teamwork Graph); decide whether a ticket shared by several PRs should wait for all of them before moving to Done
- Link from the commit status to a filtered Jira view; paginate sprint receipts
- Atlassian MCP "draft a ticket at plan time" step (MCP bonus track)

## Repository access

This repository is private while the app is being built. For the Codegeist submission, judges need to be able to see
the code: either make the repository public or give the judges access, depending on what the official rules require.
