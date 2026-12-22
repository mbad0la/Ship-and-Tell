# Ship-and-Tell

A Forge app for Jira that creates tickets from the code your team pushes, instead of making you create them first.
Built for Codegeist 2026.

With AI coding agents, work moves faster than the ticket ceremony around it, and a branch that started as a
bug fix often turns into a refactor. Ship-and-Tell works the other way round. **Every branch, and the PR raised
from it, has exactly one ticket:**

| When | What happens to the ticket |
| --- | --- |
| First push to a new branch | Found or created, then moved to **In Progress**; its description gets a **Product** view related to the team's requirements in Confluence |
| Later pushes | Refined so it describes everything on the branch, Product view included |
| PR raised (opened, or a draft marked ready) | Moved to **Proposed** once CI is green and no changes are requested; the PR's check waits for a PM; its **Start date** is set to the PR's creation date (if empty) |
| CI fails, or a reviewer requests changes | Moved to **Blocked**, with the reason in a comment; back to Proposed once fixed |
| PM accepts | The check turns green and the PR is **merged** (if CI is still green and no changes are requested). The related requirement pages get a comment. **Accepted is final.** |
| PM rejects | The check turns red and the PR is closed with a neutral comment (the branch is kept, so it can be reopened) |
| PR merged | Stays Accepted; the AI usage from the commits is attached |

1. **First push.** If the branch name contains a project key (e.g. `SHIP-12-fix-login`), that ticket is linked.
   Otherwise Claude (via Forge LLMs) reads the commits and diff and either links one open ticket that clearly covers
   the work, or creates a new one. Either way it moves to In Progress, so work in flight shows up on the board
   without anyone creating a ticket. Pushes to the default branch, bot pushes, ignored prefixes (`dependabot/`,
   `renovate/`) and branches with no new commits are skipped.
2. **Later pushes** refresh the same ticket. Tickets Ship-and-Tell created are rewritten while In Progress or Proposed;
   once a PM has accepted one, its fields are left alone and a comment describes how the scope changed. Rejected
   tickets, and tickets that existed before the branch, are never rewritten.

   **The Product view.** Every draft and refinement also relates the change to the team's broad product
   requirements, read from the Confluence spaces of the team that owns the Jira space (found through the Teamwork
   Graph) and any spaces configured per repo (see step 5). Requirements aren't specs of the change:
   Claude works out how the change relates to them, in the same call that writes the ticket. The description
   reads Product first:

   ```
   Product
     What changes for users: 1–2 sentences, no code names
     New behaviours: "When X, the product now Y" → the requirement it serves, or "not covered by requirements"
     Related requirements: each page, and how this change relates to it
     Risks and rollout: changed defaults, breaking changes, migrations (left out when there are none)
   Engineering
     what the code does
   ───
   From PR … · Pushed by …
   ```

   Requirement ids Claude makes up are dropped. Without a space configured, or with Confluence unreachable, the
   ticket is written the same way without requirement tags.
3. **PR raised.** The ticket moves to Proposed only when the PR is ready for a PM: every CI check on the head commit
   has passed and no reviewer's latest review is *Request changes*. A failing check or requested changes move it to
   **Blocked** (with the reason in a ticket comment); once CI is green and the changes are approved or dismissed, it
   moves back to Proposed. Repos without CI go straight to Proposed. The `review/approval` status stays `pending`
   throughout: our own check never counts as CI.
4. **A PM accepts or rejects** by moving the ticket on the board. The check updates automatically: green only for
   **Accepted**, red for Rejected, pending for anything else, so a misconfigured workflow blocks rather
   than lets work through. A rejected ticket also closes its PR, once, with a neutral comment.
   An accepted ticket **merges its PR**: only the exact commit the PM accepted, and only while CI is green and no
   changes are requested. If it can't merge yet, the ticket gets a comment saying why; a PR that was still waiting
   for CI is merged once CI passes. A later PR or push on an accepted ticket is never merged without a PM.
   Accepting also leaves a comment on each related requirement page (*Accepted: SHIP-42 …* and how it relates),
   once per page, so the requirements build up a record of what was delivered against them.
5. **On merge**, the AI usage from the PR's commit trailers (model, tokens, cost, turns) is attached to the ticket.
   Accepted is the final status, so the ticket doesn't move. If a PR is merged before its ticket was accepted
   (possible where the check isn't enforced), the app comments on the ticket.
6. **At the retro**, the *Ship-and-Tell Retro* Rovo agent summarises planned vs emergent work, AI cost and drift, for a
   sprint (Scrum) or the last N days (Kanban, 14 by default).

Events for the same branch are processed one at a time, so pushing and opening a PR in quick succession can't
create two tickets.

## How it fits together

| Piece | Where |
| --- | --- |
| GitHub `push`, `pull_request`, `pull_request_review`, `check_suite` and `status` webhooks → web trigger (HMAC-verified) | `src/handlers/webhook.js`, `src/lib/work-rules.js` |
| Ready for review? CI + reviews → Proposed or Blocked | `src/handlers/work.js`, `src/lib/review-rules.js` |
| Branch work: start, refine and propose the ticket (queue consumer, 900s timeout) | `src/handlers/work.js`, `src/lib/drafter.js` |
| Merge gate: ticket status → GitHub commit status | `src/lib/gate.js`, `src/handlers/issueUpdated.js` |
| Product view: requirements in, ticket description and requirement comments out | `src/lib/confluence.js`, `src/lib/product-rules.js`, `src/lib/drafter.js` |
| On merge: usage from commit trailers (and a comment if merged unaccepted) | `src/handlers/finalise.js`, `src/lib/trailers.js` |
| Issue panel (UI Kit) | `src/frontend/index.jsx`, `src/handlers/resolver.js` |
| Admin page: settings, status, setup guide (UI Kit) | `src/frontend/admin.jsx`, `src/handlers/admin.js`, `src/lib/settings.js`, `src/lib/settings-rules.js` |
| Rovo retro agent + action | `manifest.yml`, `src/handlers/rovo.js` |
| Branch ↔ PR ↔ issue links (Forge KVS) | `src/lib/store.js` |
| Per-ticket receipt (Jira issue property `ship-and-tell-receipt`) | `src/lib/jira.js` |
| Commit trailer hooks for the coding repo | `tools/ai-trailers/` |

## Setup

### 1. Jira project

- Create a company-managed project (for example key `SHIP`) whose workflow has the statuses **In Progress**,
  **Proposed**, **Blocked**, **Accepted** and **Rejected**: In Progress → Proposed → Accepted / Rejected, plus
  In Progress → Blocked, Proposed → Blocked and Blocked → Proposed. Accepted is final.
- New tickets should be created in **In Progress** (or have a transition to it). The app moves tickets between
  *In Progress*, *Proposed* and *Blocked*; only a PM moves them to Accepted or Rejected.
- Restrict *Proposed → Accepted* and *Proposed → Rejected* to a PM project role (rule: "User is in project role").
  This is the authorisation step. Remove any global "any status → Accepted/Rejected" transitions, or the
  restriction can be bypassed.
- Add the app's **Not the developer (Ship-and-Tell)** condition to the same two transitions (workflow editor →
  transition → Rules → Add rule → Restrict transition). It hides them from the ticket's assignee and from everyone
  who pushed to its branch, so nobody approves their own work, even on a team where developers are also PMs. (This
  isn't the Jira reporter, which is the app.) Members of the Jira and site admin groups (`jira-admins-…`,
  `site-admins`) are exempt and can approve any ticket.
  Pushers are matched to Atlassian accounts by email (see step 5); a pusher who can't be matched is only caught if
  they're the assignee.
- Board columns: **In Progress | Blocked | Proposed | Accepted | Rejected**.

### 2. Deploy and configure the app

```sh
npm install
forge deploy -e development
forge install -e development            # choose Jira and your site
```

Then open **Jira settings → Apps → Ship-and-Tell** (Jira admins only). The admin page has three tabs:

- **Settings:** the Jira project key, status names, GitHub token and webhook secret, merge method, requirement
  spaces and drafting model. Values saved here are kept in the app's storage and take priority over Forge
  variables; they apply to the next event, with no redeploy. Secrets are write-only (encrypted, never shown again).
- **Status:** live checks of the project, workflow statuses, start date field, GitHub token and webhook secret, and
  the webhook URL to paste into GitHub.
- **Setup guide:** the steps below, in short.

Forge variables still work, for scripted setups or as defaults (saved settings override them):

```sh
forge variables set -e development JIRA_PROJECT_KEY SHIP
# Encrypted values can't be passed as arguments: omit the value and the CLI prompts for it.
# GITHUB_TOKEN: fine-grained personal access token, see "GitHub token" below.
forge variables set -e development --encrypt GITHUB_TOKEN
forge variables set -e development --encrypt GITHUB_WEBHOOK_SECRET
# Or generate the webhook secret, copy it to the clipboard for GitHub, and pipe it in without displaying it (macOS):
#   openssl rand -hex 32 | tee >(pbcopy) | forge variables set -e development --encrypt --read-secret-value GITHUB_WEBHOOK_SECRET
forge deploy -e development             # variables take effect on the next deploy

forge webtrigger                        # copy the github-webhook URL
```

Optional variables: `CONFLUENCE_SPACE_KEYS` and `REQUIREMENTS_BY_REPO` (where product requirements live, see
step 5), `IN_PROGRESS_STATUS`, `PROPOSED_STATUS`, `BLOCKED_STATUS`, `REJECTED_STATUS`, `ACCEPTED_STATUSES`,
`IGNORED_BRANCH_PREFIXES`, `ISSUE_TYPE`, `LLM_MODEL`, `MERGE_METHOD` (`merge`, `squash` or `rebase`), `START_DATE_FIELD_NAME` (default `Start date`) or `START_DATE_FIELD_ID`
(defaults are in `src/lib/config.js`).

### What's visible on GitHub

On public repositories anyone can see a PR's checks (and the PM's approval decision reflected in them), so the check is deliberately generic: it's called
`review/approval` and only says *Preparing review*, *Updating review…*, *Waiting for approval*, *Approved* or
*Not approved*. A rejected PR's closing comment is just as neutral: *Closed: not approved in review.* Ticket keys,
Jira and the approval workflow only appear in Jira.

### GitHub token

Create a **fine-grained personal access token** (Settings → Developer settings → Personal access tokens → Fine-grained):

- **Repository access:** *Only select repositories* → the repo(s) whose PRs Ship-and-Tell should gate.
- **Repository permissions** (per GitHub's [permissions for fine-grained tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)):

  | Permission | Access | Used for |
  | --- | --- | --- |
  | Actions | Read | `GET /repos/{owner}/{repo}/actions/runs?head_sha=`, CI results (fine-grained tokens can't have *Checks*, so CI is read from Actions workflow runs) |
  | Commit statuses | Read and write | `POST /repos/{owner}/{repo}/statuses/{sha}`, the merge gate; reading other CI statuses |
  | Contents | Read and write | `GET /repos/{owner}/{repo}/compare/{basehead}`, a branch's commits and diff; `PUT /repos/{owner}/{repo}/pulls/{number}/merge`, merging an accepted PR |
  | Pull requests | Read and write | `GET /repos/{owner}/{repo}/pulls/{number}/commits` and `/reviews`, usage on merge and requested changes; close a rejected PR and comment on it |

  GitHub adds *Metadata: read* itself; nothing else is needed. Webhooks don't use the token.
- **Expiration:** the default is 30 days. Pick a date past the end of judging (3 February 2027) so the demo keeps working.
- If the repo belongs to an organization that requires approval, the token stays *pending* until an owner approves it.

### 3. GitHub repository

- **Settings → Webhooks:** payload URL = the web trigger URL, content type `application/json`, secret = `GITHUB_WEBHOOK_SECRET`,
  events: *Pushes*, *Pull requests*, *Pull request reviews*, *Statuses*, and *Check suites* or *Workflow runs*.
- **Settings → Branches:** protect `main`, require the status check `review/approval`.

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

### 5. Product requirements in Confluence (optional)

The app is a Jira app that can also be connected to Confluence on the same site (Jira required, Confluence
optional in `manifest.yml`). Connecting it lets tickets relate changes to the team's product requirements.

```sh
forge install -e development --site <site>.atlassian.net --product confluence   # connect the existing installation
forge variables set -e development CONFLUENCE_SPACE_KEYS "PROD"                  # default spaces
forge variables set -e development REQUIREMENTS_BY_REPO "ticker-tape=TT:10,DESIGN; mbad0la/Ship-and-Tell=SAT"
forge deploy -e development
```

**Which spaces a push reads** is decided from the GitHub event:

1. **By team, from the Teamwork Graph.** The app reads Atlassian's knowledge graph as the person who pushed: the Jira
   space → the Atlassian team linked to it → that team's Confluence spaces. The pusher is matched by email (the push
   event's pusher email, or the newest commit's author email), assuming their GitHub and Atlassian emails are the
   same. To use it, link an Atlassian team to the Jira space and to its Confluence space (Teams → the team → add the
   spaces), and have an org admin grant the app's graph permissions. If the pusher can't be matched or the graph
   has nothing, only the configured spaces below are used.
2. **By repo.** `REQUIREMENTS_BY_REPO` maps a repo (`owner/repo` or just `repo`) to its spaces; repos that aren't
   listed use `CONFLUENCE_SPACE_KEYS`. In both, `KEY:<page id>` limits a space to that page and the pages under it.
   (The single-space `CONFLUENCE_SPACE_KEY` and `REQUIREMENTS_ROOT_PAGE_ID` still work.)
3. **By relevance.** Within those spaces, pages sharing more words with the push (branch, PR title and description,
   commit messages, changed file paths) go first, and the spaces take turns, so the prompt budget goes to the
   related pages and no space crowds out another. This costs no extra Claude call.

With requirements from more than one space, the ticket names the space next to each page, e.g.
*Colour palette (Design)*. A space that can't be read is skipped with a warning.

Scopes it adds: `read:space:confluence` (find the space), `read:page:confluence` (read the pages) and
`write:comment:confluence` (comment when work is accepted). Adding them is a major version: upgrade the Jira
installation (`forge install --upgrade`) as a site admin. Write requirements as ordinary pages; each page is
read as plain text, and the prompt takes up to 30 pages and about 40,000 characters in total, most related first.

**Suggested assignee.** When a ticket is first drafted and has no assignee, the app reads the team's members and,
for each requirement page the ticket relates to, its owners and contributors. The member most involved is assigned
(owning a page counts 2, contributing 1; ties go to the pusher), with a comment saying why. If no member is involved,
the pusher is assigned. Tickets that already have an assignee are left alone.

The Teamwork Graph adds `read:jira-user` (match the pusher's email) and the read-only graph scopes
`read:graph:project:jira`, `read:graph:team:atlassian`, `read:graph:space:confluence`, `read:graph:user:atlassian`
and `read:graph:page:confluence`. These are declared with
`allowImpersonation: true` because drafting runs in the background with no user and reads the graph as the pusher;
an org admin grants them (admin.atlassian.com → Connected apps → Ship-and-Tell → Permissions). A missing graph
permission gives empty results rather than an error, so the configured spaces are used instead.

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
- Debounce refinement (every push calls Claude today)
- Warn before the GitHub token expires (fine-grained tokens default to 30 days)
- Abandoned branches (deleted without a PR) and PRs closed without merging leave their ticket behind
- PRs from forks are ignored
- Adopt PRs opened before the app was installed (on push, ask GitHub whether the branch already has an open PR)
- Decide whether a big scope change on an accepted ticket should send it back to Proposed
- Detect drift (planned vs shipped) and show it on the panel
- Better matching of existing tickets (Teamwork Graph)
- Cache a summary of the requirements, refreshed when a page changes, instead of sending the pages on every push
- Read the Jira project's linked Confluence spaces from Teamwork Graph instead of configuring them (needs the graph scopes and a user-context lookup)
- Requirement coverage in the retro: accepted work that was covered by requirements vs not
- Link from the commit status to a filtered Jira view; paginate sprint receipts
- Atlassian MCP "draft a ticket at plan time" step (MCP bonus track)

## Repository access

This repository is private while the app is being built. For the Codegeist submission, judges need to be able to see
the code: either make the repository public or give the judges access, depending on what the official rules require.
