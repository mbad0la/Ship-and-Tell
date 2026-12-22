# Ship-and-Tell

A Forge app for Jira that creates tickets from the code your team pushes, relates every change to the team's product
requirements in Confluence, and lets a PM's decision on the board gate and merge the pull request.

With AI coding agents, work moves faster than the ticket ceremony around it, and a branch that started as a bug fix
often turns into a refactor. Ship-and-Tell works the other way round: **every branch, and the PR raised from it, has
exactly one ticket**, written from the code, kept up to date on every push, and described in product terms first.

## Codegeist 2026 submission

| | |
| --- | --- |
| **Category** | **Apps for Software Teams**: context to ship with confidence. Issue triage that understands the change, a PM approval gate wired to the PR, and deployment awareness of what reached users |
| **Bonus prizes** | **Best Agents** (`rovo:agent` with two reusable `action` modules) and **Best app with Teamwork Graph integration** (consumes the Teamwork Graph API) |
| **Demo video** | _YouTube link (public, under 5 minutes): to be added_ |
| **Installation link** | _Developer console → Distribution → installation link: to be added_ (see [For judges](#for-judges-try-it-on-your-site)) |
| **Source** | This repository |

### How it meets the technology requirement

Ship-and-Tell is a Forge app (`manifest.yml`) that integrates with **Jira**, **Confluence**, **Rovo** and the
**Teamwork Graph**:

| Atlassian capability | How Ship-and-Tell uses it | Forge modules and APIs |
| --- | --- | --- |
| **Jira** | Creates, refines and transitions tickets; stores a per-ticket receipt; issue panel; admin page; workflow condition that stops developers approving their own work; reacts to a PM moving a ticket | `jira:issuePanel`, `jira:adminPage`, `jira:workflowCondition`, `trigger` (`avi:jira:updated:issue`), Jira REST API, issue properties |
| **Confluence** | Reads the team's product requirement pages for the ticket's Product view; the Rovo agent updates them with the PM from delivered work | Multi-app compatibility (Jira required, Confluence optional), Confluence REST API v2 |
| **Rovo** | The *Ship-and-Tell* agent runs retros, requirement coverage, requirement suggestions and release notes, and updates the requirement pages with what was delivered, with the user | `rovo:agent`, `action` (`get-receipts`, `get-requirements`, `get-delivered-work`, `update-requirement-page`, `create-requirement-page`) |
| **Teamwork Graph** | Finds the Confluence spaces of the team that owns the Jira space, and suggests an assignee from who owns the related requirement pages | Teamwork Graph API (read-only graph scopes) |
| **Forge platform** | GitHub webhooks in, long-running drafting in the background, settings and secrets per installation | `webtrigger`, `consumer` (async events, 900 s), `function`, Forge KVS and secret storage, `llm` |

**Forge LLMs.** Tickets are drafted by Claude through Forge LLMs (`llm` module, `@forge/llm`). Codegeist doesn't require
or fund Forge LLMs; Ship-and-Tell uses them because drafting runs in the background with no user to hand the work to
Rovo. Every Claude call is billed at the chosen model's
[Forge LLMs rate](https://developer.atlassian.com/platform/forge/runtime-reference/forge-llms-models/); the model is a
setting (default `claude-sonnet-5-5`).

### Bonus prize: Best Agents

The **Ship-and-Tell** Rovo agent (`rovo:agent`, key `retro-agent`) reads the receipts Ship-and-Tell keeps on every
ticket, and the requirement pages, as the user who is chatting, so it only sees and changes what they can. Its actions
are ordinary `action` modules that other agents can use as tools:

- `get-receipts`: receipts for a sprint (Scrum) or the last N days (Kanban): origin (planned or emergent), what shipped,
  what changes for users, behaviours tagged with the requirement they serve, and review history.
- `get-requirements`: the configured requirement pages (title, space, link, last updated, excerpt), optionally for one space.
- `get-delivered-work`: the requirement pages that accepted tickets relate to (from their receipts), with each page's text
  and the tickets delivered against it, flagging those accepted since the page was last edited; and the accepted
  behaviours no requirement page covers.
- `update-requirement-page` (`UPDATE`): writes agreed text onto a requirement page as a new page version, appended by
  default.
- `create-requirement-page` (`CREATE`): a new requirement page with agreed text, as a draft unless the user asks to publish.

It does five jobs: **retro**, **requirement coverage**, **requirement suggestions**, **release notes** and **updating
the requirements from delivered work**. The last one closes the loop: code → ticket related to requirement pages →
accepted → the agent and the PM agree the new requirement text → the page is updated, so the next ticket is written
against requirements that describe the product as it is. See step 6 of [How it works](#how-it-works).

### Bonus prize: Teamwork Graph

On every push the app reads the graph **as the person who pushed** (matched by email), using read-only graph scopes
with offline impersonation:

1. **Jira space → its Atlassian team → the team's Confluence spaces**: where the product requirements live, so no space
   needs to be configured when teams are linked.
2. **Team members, and the owners and contributors of the related requirement pages**: to suggest an assignee for a new ticket.

A missing graph permission returns empty results, so the configured spaces are used instead. Details are under
[Product requirements in Confluence](#5-product-requirements-in-confluence-optional).

## How it works

| When | What happens to the ticket |
| --- | --- |
| First push to a new branch | Found or created, then moved to **In Progress**; its description gets a **Product** view related to the team's requirements in Confluence |
| Later pushes | Refined so it describes everything on the branch, Product view included |
| PR raised (opened, or a draft marked ready) | Moved to **Proposed** once CI is green and no changes are requested; the PR's check waits for a PM; its **Start date** is set to the PR's creation date (if empty) |
| CI fails, or a reviewer requests changes | Moved to **Blocked**, with the reason in a comment; back to Proposed once fixed |
| PM accepts | The check turns green and the PR is **merged** (if CI is still green and no changes are requested). **Accepted is final.** |
| PM rejects | The check turns red and the PR is closed with a neutral comment (the branch is kept, so it can be reopened) |
| PR merged | Stays Accepted; the Jira link to the PR shows as merged |

1. **First push.** If the branch name contains a project key (e.g. `SHIP-12-fix-login`), that ticket is linked.
   Otherwise Claude reads the commits and diff and either links one open ticket that clearly covers the work, or
   creates a new one. Either way it moves to In Progress, so work in flight shows up on the board without anyone
   creating a ticket. Pushes to the default branch, bot pushes, ignored prefixes (`dependabot/`, `renovate/`) and
   branches with no new commits are skipped.
2. **Later pushes** refresh the same ticket. Tickets Ship-and-Tell created are rewritten while In Progress or Proposed;
   once a PM has accepted one, its fields are left alone and a comment describes how the scope changed. Rejected
   tickets, and tickets that existed before the branch, are never rewritten.

   **The Product view.** Every draft and refinement also relates the change to the team's broad product
   requirements, read from the Confluence spaces of the team that owns the Jira space (found through the Teamwork
   Graph) and any spaces configured per repo (see setup step 5). Requirements aren't specs of the change: Claude works
   out how the change relates to them, in the same call that writes the ticket. The description reads Product first:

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
   **Accepted**, red for Rejected, pending for anything else, so a misconfigured workflow blocks rather than lets work
   through. A rejected ticket also closes its PR, once, with a neutral comment. An accepted ticket **merges its PR**:
   only the exact commit the PM accepted, and only while CI is green and no changes are requested. If it can't merge
   yet, the ticket gets a comment saying why; a PR that was still waiting for CI is merged once CI passes. A later PR
   or push on an accepted ticket is never merged without a PM. Nothing is written to Confluence on acceptance: the
   receipt already records which requirement pages the work relates to, and the agent (step 6) uses it to bring
   those pages up to date with the PM.
5. **On merge**, the receipt records the merge and the ticket's link to the PR shows as merged. Accepted is the final
   status, so the ticket doesn't move. If a PR is merged before its ticket was accepted (possible where the check
   isn't enforced), the app comments on the ticket.
6. **Ask the Ship-and-Tell agent** (Rovo Chat). It reads the receipts, and the requirement pages, as the user asking,
   and does five jobs, for a sprint (Scrum) or the last N days (Kanban, 14 by default):
   - **Retro:** planned vs emergent work, what was blocked and why, what a PM rejected (with their note), and scope
     that kept growing after acceptance. Each receipt keeps this review history.
   - **Requirement coverage:** which requirements got accepted work, which got none, and shipped behaviours no
     requirement covers, grouped into themes.
   - **Requirement suggestions:** proposed additions to requirement pages, or new pages, for uncovered themes, as text
     for the PM to review.
   - **Release notes:** customer-facing notes from the accepted tickets' "what changes for users".
   - **Update requirements from delivered work:** the agent groups the accepted tickets by the requirement pages their
     receipts relate them to, shows which deliveries a page doesn't reflect yet, groups the accepted behaviours no page
     covers into themes (each becomes an addition to a page or a **new page**), and drafts the new text *with* the person
     chatting. Nothing is written until they approve the final text. It then appends it to the page (or rewrites the
     page, if asked) as a new version that can be restored from the page history, or creates a new page as a draft.
     It writes as that person, only in the configured requirement spaces, and the version message names the tickets.

   Team level only: it never ranks or singles out people.

Events for the same branch are processed one at a time, so pushing and opening a PR in quick succession can't create
two tickets.

> **AI usage tracking is deprecated.** Earlier versions read AI usage (model, tokens, cost, turns) from commit trailers
> and showed it on the ticket. It was removed while the way usage is captured settles; it lives in git history if it
> comes back.

## For judges: try it on your site

Ship-and-Tell connects a GitHub repository to a Jira project, so trying it takes a Jira site you administer and a
GitHub repository you own. About 15 minutes:

1. **Install** from the installation link above, onto **Jira** on your site (you must be a site admin). To see the
   Product view, also install it onto **Confluence** on the same site.
2. **Create the Jira project and workflow** described in [setup step 1](#1-jira-project).
3. **Open Jira settings → Apps → Ship-and-Tell.** On **Settings**, enter the project key, a GitHub token
   ([permissions](#github-token)) and a webhook secret; for the Product view, add your requirement space keys. On
   **Status**, check everything is green and copy the webhook URL.
4. **Add the webhook and branch protection** to your GitHub repository ([setup step 3](#3-github-repository)).
5. **Push a branch**, watch its ticket appear In Progress, open a PR, then accept the ticket as a PM.

The demo video walks through the same flow on our site, including the Rovo agent.

## Run your own copy

Anyone can deploy Ship-and-Tell as their own Forge app. Nothing in the code is tied to our site: the project,
statuses, GitHub credentials and requirement spaces are all settings, saved per installation on the admin page.

**Prerequisites:** Node.js 24, the [Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/)
(logged in with `forge login`), an Atlassian site where you're an admin (with Confluence if you want the Product view),
and a GitHub repository you administer. For the Teamwork Graph features, an org admin of the site's organization.

```sh
git clone <this repository> && cd Ship-and-Tell
npm install
forge register                          # gives the app your own app id (manifest.yml carries ours)
forge deploy -e development --non-interactive
forge install -e development --site <your-site>.atlassian.net --product jira --non-interactive
forge install -e development --site <your-site>.atlassian.net --product confluence --non-interactive   # optional: Product view
```

Then follow [Setup](#setup) from step 1, configuring the app on its admin page (step 2).

To share your copy with other sites, deploy to **production** (`forge deploy -e production`) and enable sharing in the
developer console (*Distribution → Sharing*); that gives you an installation link. Production also keeps the app
alive: from 1 February 2027, development and staging deployments expire.

## Setup

### 1. Jira project

- Create a company-managed project (for example key `SHIP`) whose workflow has the statuses **In Progress**,
  **Proposed**, **Blocked**, **Accepted** and **Rejected**: In Progress → Proposed → Accepted / Rejected, plus
  In Progress → Blocked, Proposed → Blocked and Blocked → Proposed. Accepted is final.
- New tickets should be created in **In Progress** (or have a transition to it). The app moves tickets between
  *In Progress*, *Proposed* and *Blocked*; only a PM moves them to Accepted or Rejected.
- Restrict *Proposed → Accepted* and *Proposed → Rejected* to a PM project role (rule: "User is in project role").
  This is the authorisation step. Remove any global "any status → Accepted/Rejected" transitions, or the restriction
  can be bypassed.
- Optionally, add the app's **Not the developer (Ship-and-Tell)** condition to the same two transitions (workflow
  editor → transition → Rules → Add rule → Restrict transition). It hides them from the ticket's assignee and from
  everyone who pushed to its branch, so nobody approves their own work, even on a team where developers are also PMs.
  (This isn't the Jira reporter, which is the app.) Members of the Jira and site admin groups (`jira-admins-…`,
  `site-admins`) are exempt and can approve any ticket. Pushers are matched to Atlassian accounts by email (see
  step 5); a pusher who can't be matched is only caught if they're the assignee. Remove the condition before
  uninstalling the app: Jira can't evaluate it without the app, and the transitions would be hidden from everyone.
- Also add the app's **Downstream tests done (Ship-and-Tell)** validator to both transitions. When repos depend on
  the one that changed (admin page → *Downstream repos*, e.g. `Ship-and-Tell=ship-and-tell-playground`), raising
  the PR gives each of them a test ticket (label `downstream-test`) that **blocks** the shipped ticket. The validator
  refuses Accepted until those are done, and refuses Accepted or Rejected while the check is missing or older than
  the latest push (it re-runs on every push). Repos with no downstream repos are never held up.
- Board columns: **In Progress | Blocked | Proposed | Accepted | Rejected**.

### 2. Configure the app

Open **Jira settings → Apps → Ship-and-Tell** (Jira admins only). The admin page has three tabs:

- **Settings:** the Jira project key, status names, GitHub token and webhook secret, merge method, requirement spaces
  and drafting model. Values are kept in the app's storage for this installation and apply to the next event, with no
  redeploy. Secrets are write-only (encrypted, never shown again).
- **Status:** live checks of the project, workflow statuses, start date field, GitHub token and webhook secret, and the
  webhook URL to paste into GitHub.
- **Setup guide:** these steps, in short.

For scripted setups, every setting can also be a Forge variable; saved settings take priority over them. Encrypted
values can't be passed as arguments: omit the value and the CLI prompts for it.

```sh
forge variables set -e development JIRA_PROJECT_KEY SHIP
forge variables set -e development --encrypt GITHUB_TOKEN
forge variables set -e development --encrypt GITHUB_WEBHOOK_SECRET
# Or generate the webhook secret, copy it to the clipboard for GitHub, and pipe it in without displaying it (macOS):
#   openssl rand -hex 32 | tee >(pbcopy) | forge variables set -e development --encrypt --read-secret-value GITHUB_WEBHOOK_SECRET
forge deploy -e development             # variables take effect on the next deploy
```

Other variables: `CONFLUENCE_SPACE_KEYS` and `REQUIREMENTS_BY_REPO` (see step 5), `IN_PROGRESS_STATUS`,
`PROPOSED_STATUS`, `BLOCKED_STATUS`, `REJECTED_STATUS`, `ACCEPTED_STATUSES`, `IGNORED_BRANCH_PREFIXES`, `ISSUE_TYPE`,
`LLM_MODEL`, `MERGE_METHOD` (`merge`, `squash` or `rebase`), `START_DATE_FIELD_NAME` (default `Start date`) or
`START_DATE_FIELD_ID`. Defaults are in `src/lib/config.js`.

#### GitHub token

Create a **fine-grained personal access token** (GitHub → Settings → Developer settings → Personal access tokens →
Fine-grained):

- **Repository access:** *Only select repositories* → the repo(s) whose PRs Ship-and-Tell should gate.
- **Repository permissions** (per GitHub's
  [permissions for fine-grained tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)):

  | Permission | Access | Used for |
  | --- | --- | --- |
  | Actions | Read | `GET /repos/{owner}/{repo}/actions/runs?head_sha=`, CI results (fine-grained tokens can't have *Checks*, so CI is read from Actions workflow runs) |
  | Commit statuses | Read and write | `POST /repos/{owner}/{repo}/statuses/{sha}`, the merge gate; reading other CI statuses |
  | Contents | Read and write | `GET /repos/{owner}/{repo}/compare/{basehead}`, a branch's commits and diff; `PUT /repos/{owner}/{repo}/pulls/{number}/merge`, merging an accepted PR |
  | Pull requests | Read and write | `GET /repos/{owner}/{repo}/pulls/{number}/reviews`, requested changes; close a rejected PR and comment on it |

  GitHub adds *Metadata: read* itself; nothing else is needed. Webhooks don't use the token.
- **Expiration:** the default is 30 days, after which the app can't read or gate PRs until a new token is saved.
- If the repo belongs to an organization that requires approval, the token stays *pending* until an owner approves it.

### 3. GitHub repository

- **Settings → Webhooks:** payload URL = the webhook URL from the admin page's **Status** tab, content type
  `application/json`, secret = the webhook secret you saved, events: *Pushes*, *Pull requests*, *Pull request
  reviews*, *Statuses*, and *Check suites* or *Workflow runs*.
- **Settings → Branches:** protect `main`, require the status check `review/approval`.

> **Private repositories:** everything works on a private repo (webhooks, drafting, refinement, and the commit status
> on the PR), but **making the check required** needs GitHub Pro, Team or Enterprise for private repos. On a free
> personal account the check is still shown, but it is advisory: the merge button won't be blocked. Use a public repo
> or a paid plan if the merge gate needs to be enforced.

**What's visible on GitHub.** On public repositories anyone can see a PR's checks, so the check is deliberately
generic: it's called `review/approval` and only says *Preparing review*, *Updating review…*, *Waiting for approval*,
*Approved* or *Not approved*. A rejected PR's closing comment is just as neutral: *Closed: not approved in review.*
Ticket keys, Jira and the approval workflow only appear in Jira.

### 4. Rovo agent

Nothing to configure: once the app is installed, **Ship-and-Tell** appears in Rovo Chat's agent list. It needs Rovo on
the site, and the requirement spaces from step 5 for coverage and suggestions.

### 5. Product requirements in Confluence (optional)

Ship-and-Tell is a Jira app that can also be installed onto Confluence on the same site (Jira required, Confluence
optional in `manifest.yml`). Doing so lets tickets relate changes to the team's product requirements. Write
requirements as ordinary pages; each is read as plain text, and the prompt takes up to 30 pages and about 40,000
characters in total, most related first.

**Which spaces a push reads** is decided from the GitHub event:

1. **By team, from the Teamwork Graph.** The app reads the graph as the person who pushed: the Jira space → the
   Atlassian team linked to it → that team's Confluence spaces. The pusher is matched by email (the push event's
   pusher email, or the newest commit's author email), assuming their GitHub and Atlassian emails are the same. To use
   it, link an Atlassian team to the Jira space and to its Confluence space (Teams → the team → add the spaces), and
   have an org admin grant the app's graph permissions. If the pusher can't be matched or the graph has nothing, only
   the configured spaces below are used.
2. **By repo.** *Requirement spaces per repo* (`REQUIREMENTS_BY_REPO`) maps a repo (`owner/repo` or just `repo`) to
   its spaces, e.g. `payments-api=PAY; acme/web=WEB,DESIGN`; repos that aren't listed use the *default requirement
   spaces* (`CONFLUENCE_SPACE_KEYS`). In both, `KEY:<page id>` limits a space to that page and the pages under it.
3. **By relevance.** Within those spaces, pages sharing more words with the push (branch, PR title and description,
   commit messages, changed file paths) go first, and the spaces take turns, so the prompt budget goes to the related
   pages and no space crowds out another. This costs no extra Claude call.

With requirements from more than one space, the ticket names the space next to each page, e.g.
*Colour palette (Design)*. A space that can't be read is skipped with a warning.

**Suggested assignee.** When a ticket is first drafted and has no assignee, the app reads the team's members and, for
each requirement page the ticket relates to, its owners and contributors. The member most involved is assigned (owning
a page counts 2, contributing 1; ties go to the pusher), with a comment saying why. If no member is involved, the
pusher is assigned. Tickets that already have an assignee are left alone.

**Scopes.** Confluence: `read:space:confluence` (find the space), `read:page:confluence` (read the pages) and,
for the agent's requirement updates, run as the user, `write:page:confluence` (update or create the page). Teamwork Graph: `read:jira-user` (match the pusher's
email) and the read-only `read:graph:project:jira`, `read:graph:team:atlassian`, `read:graph:space:confluence`,
`read:graph:user:atlassian` and `read:graph:page:confluence`, declared with `allowImpersonation: true` because drafting
runs in the background and reads the graph as the pusher. An org admin grants them (admin.atlassian.com → Connected
apps → Ship-and-Tell → Permissions). A missing graph permission gives empty results rather than an error.

## How it fits together

| Piece | Where |
| --- | --- |
| GitHub `push`, `pull_request`, `pull_request_review`, `check_suite` and `status` webhooks → web trigger (HMAC-verified) | `src/handlers/webhook.js`, `src/lib/work-rules.js` |
| Branch work: start, refine and propose the ticket (queue consumer, 900 s timeout) | `src/handlers/work.js`, `src/lib/drafter.js` |
| Ready for review? CI + reviews → Proposed or Blocked | `src/handlers/work.js`, `src/lib/review-rules.js` |
| Merge gate: ticket status → GitHub commit status, merge on accept | `src/lib/gate.js`, `src/lib/readiness.js`, `src/handlers/issueUpdated.js` |
| Product view: requirements in, ticket description out | `src/lib/confluence.js`, `src/lib/product-rules.js`, `src/lib/drafter.js` |
| Teamwork Graph: team spaces and suggested assignee | `src/lib/graph.js`, `src/lib/graph-rules.js` |
| Workflow condition: developers can't approve their own work | `manifest.yml` (`jira:workflowCondition`) |
| On merge: receipt and PR link marked merged (and a comment if merged unaccepted) | `src/handlers/finalise.js` |
| Issue panel (UI Kit) | `src/frontend/index.jsx`, `src/handlers/resolver.js` |
| Admin page: settings, status, setup guide (UI Kit) | `src/frontend/admin.jsx`, `src/handlers/admin.js`, `src/lib/settings.js`, `src/lib/settings-rules.js` |
| Rovo agent *Ship-and-Tell* + actions `get-receipts`, `get-requirements`, `get-delivered-work`, `update-requirement-page`, `create-requirement-page` | `manifest.yml`, `src/handlers/rovo.js`, `src/lib/retro-rules.js`, `src/lib/requirement-update-rules.js` |
| Branch ↔ PR ↔ issue links (Forge KVS) | `src/lib/store.js` |
| Per-ticket receipt (Jira issue property `ship-and-tell-receipt`) | `src/lib/jira.js` |

## Troubleshooting

- **A ticket stays In Progress after CI passed.** The CI event may not have reached the app. Mark the PR as draft and
  then ready again: the app re-checks it. Check `forge logs` for a "Could not queue" line.
- **Accepting is refused with "New commits were pushed after the downstream check".** The check re-runs on every push;
  wait a minute, or push again if it keeps failing.
- **Tickets aren't assigned, or requirements come only from configured spaces.** The Teamwork Graph sometimes answers
  "permission checks are temporarily unavailable"; the app retries a few times, then drafts without it.
- **The admin page says the GitHub token is accepted, but merging fails.** Fine-grained tokens don't report their
  permissions: compare them with the list under *GitHub token*.

## Development

```sh
npm test        # unit tests: signature checks, gate and review rules, the Product view, graph ranking, settings, LLM reply parsing
forge lint
forge tunnel    # run functions locally against your site
forge logs -e development
```

## Roadmap

The main flow works end to end. Open TODOs are marked in the code (`grep -rn TODO src`):

- Re-check PRs whose readiness is still waiting, in case a webhook was lost while the app was being deployed
- Retry once if the LLM's JSON doesn't parse; debounce refinement (every push calls Claude today)
- Warn before the GitHub token expires; a GitHub App instead of a personal token
- Abandoned branches (deleted without a PR) and PRs closed without merging leave their ticket behind; PRs from forks are ignored
- Adopt PRs opened before the app was installed
- Decide whether a big scope change on an accepted ticket should send it back to Proposed
- Detect drift (planned vs shipped) and show it on the panel
- Better matching of existing tickets (Teamwork Graph)
- Cache a summary of the requirements, refreshed when a page changes, instead of sending the pages on every push
- Record why a PM rejected work in a structured way (today the note is their latest comment, if any)
- Link from the commit status to a filtered Jira view; paginate sprint receipts
