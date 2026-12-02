# PR Reviewer — design

Date: 2026-11-11.

## Why

A daily routine runs a PR review skill on every PR
waiting on me and prints all results into one long session. Reading that wall of
text, it is hard to tell the PRs apart, to know whether a PR is a first review or a
re-request, and posting means typing "post findings 1 and 3 on #4776" back into chat.

This tool replaces the reading-and-posting step with one screen.

## Goals

1. See the reviews the routine already made, one PR at a time.
2. Tell at a glance whether a PR is a **first review** or a **re-request after my
   comments**, who already commented or approved, with a link to GitHub.
3. Tick the comments to post and choose Approve / Comment / Request changes.
4. See every PR I am assigned to.
5. Trigger a new review of a PR from the app, using Claude with the skill.

## Hard rules (what would make this a failure)

- **Never post a comment that was not selected.**
- **Never post twice.**

## Non-goals

- More than one repo at a time. One configured repository.
- Merged or closed PRs.
- Replying to or resolving threads, self-review of own PRs.
- Running anywhere but the owner's machine. No hosting, no login screen.

## Decisions made with the owner

- Layout: inbox on the left, one PR open on the right.
- A local app that posts straight to GitHub (not a hosted artifact).
- The list: open PRs where the owner is a requested reviewer or assignee, or has already
  reviewed. A PR with no saved review still appears, marked "not reviewed yet".
- Comment text can be edited before posting.
- One confirmation that shows exactly what will be sent.
- "Review with Claude" runs `claude -p` in the background. The owner signs the CLI in
  under the configured profile. A copy-prompt fallback stays for when it is not.

## Calls made by the builder (not discussed in detail)

- Node, no dependencies, plain HTML/JS.
- Machine-specific values (repository, account, folders, skill name) live in
  `config.local.json`, which git ignores; `config.json` carries placeholders.
- Binds to `127.0.0.1:4777`. Rejects requests whose `Host`/`Origin` is not that address,
  so another web page cannot post through it.
- GitHub access through `gh` with `GH_TOKEN=$(gh auth token --user <ghUser>)`,
  never `gh auth switch`.
- Groups: **Re-requested** (review requested now + an earlier review of mine exists),
  **First review** (requested or assigned, no earlier review of mine),
  **Waiting on author** (I reviewed, nothing requested now).
- Nothing is ticked and no verdict is chosen when a PR opens. The routine's verdict is
  shown as a suggestion only.
- The posted-findings ledger lives in the tool's `data/posted/`, not in the reviews
  folder, so the routine never mistakes it for a review file.

## Data sources

| What | Where |
|---|---|
| Routine reviews | `<reviewsDir>/<pr>/<sha7>.md` (the skill's final report block) |
| PR list, reviewers, my reviews | GitHub GraphQL search (`review-requested:`, `assignee:`, `reviewed-by:`) |
| Threads, who commented | GraphQL `reviewThreads` + issue comments |
| Diff lines (comment anchors) | REST `pulls/<n>/files` patches |

The review file is parsed, never re-formatted. Only table rows are postable. The
sections Prior findings, Already Noted, Optional follow-ups, Dropped and Summary are
read-only.

## Posting

One request: `POST repos/<repo>/pulls/<n>/reviews` with `commit_id` = current head,
the event, inline `comments` and a `body`. Same shape the skill uses:

- inline comment body: `<emoji> **<Severity>** — <comment>`
- a finding whose line is not in the current diff (or is `body (L<n>)`) goes into the
  review body as `path:line` + comment
- `N–N` lines post as a multi-line comment when both ends are in one hunk

Flow: the page asks the server for a **preview**. The server builds the exact payload
and returns it with a hash. The confirmation shows that payload. On confirm the page
sends the same selection plus the hash; the server rebuilds the payload and refuses
if the hash differs. What was shown is what is sent.

### Guards

Never post unselected:
- only finding ids named in the request are used; unknown ids are an error
- read-only sections have no ids
- preview hash must match

Never post twice:
- one request, all or nothing
- a per-PR lock on the server while a post is in flight; the button locks on confirm
- the ledger: a finding id that was posted is refused, also after a restart
- before sending, the owner's existing comments on the PR are fetched; a finding with the
  same file, line and text is refused, and so is a body finding already in one of their
  review bodies
- an existing review of theirs at the current head is shown as a warning in the
  confirmation

Other warnings shown before posting: head moved since the review was written; findings
that will land in the body because their line left the diff.

## Review with Claude

`claude -p "<prompt>" --permission-mode auto` with `CLAUDE_CONFIG_DIR` set, cwd = the
app repo checkout. The prompt is the same brief the routine gives its agents. Output
goes to `data/jobs/<pr>-<time>.log`. One job per PR at a time, a 30 minute cap. The
job is "done" when the process exits; the app then re-reads the reviews folder. A
"Not logged in" exit is reported as such, with the copy-prompt fallback.

## My PRs mode

Added 2026-11-27. A switch in the header ("To review" / "My PRs") turns the app around:
the list shows the owner's own open PRs and what each one needs from them.

- Groups: **Needs you** (failing CI, conflicts, a thread whose last word is not the
  owner's, or changes requested), **Waiting on reviewers**, **Approved, ready to merge**,
  **Drafts**.
- Data: one GraphQL search (`author:<me>`) with `mergeable`, `mergeStateStatus`,
  `reviewDecision`, the head commit's `statusCheckRollup` and `reviewThreads`. "Behind by N"
  comes from the REST compare API, because GitHub reports `BLOCKED` before `BEHIND`.
- Direct GitHub actions, one click each: **Add team + assign me** (requests only the
  configured reviewers who are neither requested nor have reviewed; assigns the owner if
  not yet), **Update branch** (`PUT pulls/<n>/update-branch` with `expected_head_sha`,
  refused when there are conflicts), **Re-run failed jobs** (per workflow run).
- Claude actions: **Address comments**, **Fix CI**, **Resolve conflicts**. Changed
  2026-11-30 from background `claude -p` jobs to Claude Code sessions, so the owner sees
  and steers every step. The confirmation shows the full prompt (with a copy button);
  confirming runs `open [-a <claude.desktopApp>] claude://code/new?q=<prompt>&folder=<claude.cwd>`,
  which opens a new session in the desktop app with the prompt filled in. It does not run
  until the owner presses send. Each prompt makes Claude work in a worktree (the
  session's own, or a new one), push to the PR branch without force, never merge, and ask
  before it posts, replies, resolves or re-requests anything on GitHub. "Review with
  Claude" in the review inbox stays a background job: the app reads the file it writes.
- **Sync with base** (list-level, added 2026-12-02): `GET /api/mine/sync` re-reads the
  owner's open PRs and runs the compare API on each (5 at a time; ~15 s for a dozen).
  It lists those with conflicts or `behind_by > 0`, plus any PR stacked on one of them
  (its base is another listed PR's head), ordered parents first. The prompt is cached
  under a random id for 15 minutes; `POST /api/mine/sync {id}` opens exactly that
  prompt, so the session gets what the dialog showed. The prompt has Claude re-check
  each PR live, use `update-branch` when there are no conflicts, merge in a worktree
  otherwise, look for squash-artifact leaks and dropped base work, run the checks, push
  fast-forward only, and update children after their parent.
- Every action re-reads the PR first and refuses PRs that are closed or not the owner's.
- Config: `myPrs.reviewers` (logins), `myPrs.assignSelf`, `claude.addressSkill`,
  `claude.stackSkill`.

## Tests

`node --test`: the parser against real review-file shapes, diff anchoring, grouping,
payload building and every guard above, the job runner with a fake command.
