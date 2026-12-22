# Ticket assignment from the Teamwork Graph

Status: building · spike done · 2026-12-22

## Idea

Suggest (and set) a ticket's assignee from Atlassian's knowledge graph: the people on the team that owns the Jira
space, ranked by how much they've recently worked on the ticket's repository (PRs created or reviewed).

## Decisions (locked)

| # | Decision | Why |
| --- | --- | --- |
| 1 | Signal = **space → team(s) → members, ranked by PRs created/reviewed in this repo recently**. | Uses only curated queries that exist today (`atlassianTeamsBySpace`, `atlassianTeamMembers`, `atlassianUserPullRequests`); no persisted Cypher (enablement undocumented). |
| 2 | **Automatic, part of drafting** (no button): the graph is read in the queue consumer as the pusher, via `asUser(accountId)` offline impersonation; pusher matched by GitHub email = Atlassian email. | Supersedes the panel button: the spike showed impersonation works once graph scopes set `allowImpersonation`. |
| 3 | Step 0 is a **spike**: introspect the live schema and run each query raw before building ranking. | Docs don't state node types, `AtlassianUserPullRequestRole` values, or team/space ARI formats. |

## Teamwork Graph facts (docs, Dec 2026)

- Preview. `api.asUser().requestTeamworkGraph(query, variables)` (backend) or `requestTeamworkGraph` from `@forge/bridge`.
- Endpoint `POST /gateway/api/graphql/twg`; curated fields are top-level on `Query`, Relay connections (`first` ≤ 25, `after`).
- Per-object scopes, granted by an org admin (Connected apps → app → Permissions). **A missing scope returns empty, not an error** — including on an intermediate hop.
- Raw `cypherQuery` unavailable to new apps.
- **Every query needs an operation name** shaped `company_operation` (company ≥ 3 chars, operation ≥ 4), e.g.
  `query shipandtell_teamsBySpace(...)`; anonymous queries fail with a `DataFetchingException`.
- Confirmed by the spike (2026-12-19): `atlassianTeamsBySpace(spaceAri: ID!, first, after)`,
  `atlassianTeamMembers(teamAri: ID!, first, after)`, `atlassianUserPullRequests(userId: ID!, roles: [CREATED|REVIEWED],
  since: String!, first, after)`. Space ARI `ari:cloud:jira:<cloudId>:project/<projectId>` and user ARI
  `ari:cloud:identity::user/<accountId>` are accepted (no errors); both data calls returned empty edges.
- Curated queries on this site (2026-12-21) relevant to pages: no "pages by team / space / repo" query. Pages are
  reachable from a **user** (`atlassianUserContent(userId, roles, since)`) or from a **page**
  (`confluencePageLinkedConfluencePages`, `confluencePageCreator/Owners/Contributors`). Also present:
  `spacesByAtlassianTeam`, `atlassianUserInTeams`, `jiraWorkItemDevelopmentArtifacts`,
  `jiraWorkItemLinkedExternalPullRequests`, `customQuery`, `cypherQuery`.
- **Working chain (2026-12-21, v7, after linking team "Ship-and-Tell" to the SHIP space and its Confluence space):**
  SHIP space → `atlassianTeamsBySpace` → team `ari:cloud:identity::team/<uuid>` → `atlassianTeamMembers` (users;
  one edge came back `null` with a NullValueInNonNullableField error, so skip null nodes) and `spacesByAtlassianTeam`
  (`JiraSpace` + `ConfluenceSpace`). A user → `atlassianUserContent` → `ConfluencePage` (`id` = 
  `ari:cloud:confluence:<cloudId>:page/<pageId>`, `title`, `content: ConfluenceBodies`, `space`, `owner`, `author`,
  `lastUpdatedAt`, `webUrl`) → `confluencePageOwners` / `confluencePageContributors` (users). Linked pages: none yet.
- **Graph from background code works (2026-12-22, v8.1):** `api.asUser(accountId).requestTeamworkGraph(...)` from a web
  trigger (no user) returns data once each graph scope opts in. Without it: `401 NO_IMPERSONATION_SCOPES_DEFINED`.
  Manifest form (scopes as a map; the CLI schema calls the property "not yet supported" but lint, deploy and the call work):
  `read:graph:team:atlassian: { allowImpersonation: true }`, other scopes `{}`. Deployed as a minor version (no upgrade).
- `cypherQuery` is closed to apps ("Use a persisted query via customQuery instead"). No "pages in a space" query, so
  team pages = members' content filtered to the team's Confluence space.
- The graph intermittently returns `PERMISSION_RATE_LIMITED` (503, `retryable: true`): retry with a short delay.
- `ExternalPullRequest` has `url`, `title`, `status`, `author`, `reviewers[{ user, approvalStatus }]`, `repositoryId`, `containerId` — no repo name; filter by `url` prefix (`https://github.com/<owner>/<repo>/pull/`).

## Spike (slice 0)

- Manifest scopes: `read:graph:project:jira`, `read:graph:team:atlassian`, `read:graph:user:atlassian`,
  `read:graph:pull-request:external`, `read:graph:repository:external`, `read:graph:issue:jira`.
  Scope change ⇒ deploy, `forge install --upgrade`, and an org admin grants the graph scopes.
- Resolver `kgProbe` (asUser): introspect `Query` field args/types for the three fields and the
  `AtlassianUserPullRequestRole` enum; then run `atlassianTeamsBySpace` (space ARI built from `context.cloudId` +
  project id), `atlassianTeamMembers` for the first team, `atlassianUserPullRequests` for the viewer. Return raw JSON.
- Panel: a dev-only "Probe knowledge graph" button that shows the raw result.
- **Site prerequisites to check:** an Atlassian Team linked to the SHIP space; GitHub PR data present in the graph
  (connector / GitHub for Jira) — the spike shows empty results if either is missing.

## Slice 1: the graph chooses the requirement spaces (built, #20)

Pusher email → Jira user search → account; as that account: SHIP space → `atlassianTeamsBySpace` →
`spacesByAtlassianTeam` → Confluence spaces, put before the configured spaces in `getRequirements`. Falls back to the
configured spaces. Code: `src/lib/graph.js`, `src/lib/graph-rules.js`.

## Slice 2: suggested assignee

On the first push, as the pusher: the team's members (`atlassianTeamMembers`), ranked by ownership of and
contributions to the requirement pages the draft relates to (`confluencePageOwners`, `confluencePageContributors`);
the top member becomes the assignee if the ticket has none, with a comment saying why. Fallback: the pusher.
PR history (`atlassianUserPullRequests`) joins the ranking once GitHub data reaches the graph.

## Open questions

- Space and team ARI formats; role enum literals; node types (spike answers these).
- Whether GitHub PRs reach the graph on this site, and from which connector.
- Rate: N members × 1 PR query each (≤ 25 per page) — fine for small teams; cap members at 25.
