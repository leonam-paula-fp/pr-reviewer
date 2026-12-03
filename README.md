# PR Reviewer

A local web app for working through the pull requests waiting on your review.

It lists every open PR where you are a requested reviewer or assignee, shows why each
one is there and who has already reviewed it, and lets you post a review to GitHub
without leaving the page. If you have an AI review routine that saves its findings to
disk, the findings appear with tick boxes: tick the ones you agree with, edit the
wording, pick a verdict, and post them as one GitHub review.

It runs on your own machine, talks to GitHub through your own `gh` login, and has no
dependencies beyond Node.

## What it does

- **Inbox.** Open PRs grouped into *Re-requested* (you reviewed before and were asked
  again), *First review* and *Waiting on author*. Search, filter by status, author,
  assignee and age, and sort. The list column can be dragged wider.
- **PR detail.** Reviewers and their verdicts, open threads, your earlier reviews, and
  the saved findings for the commit that was reviewed.
- **Posting.** Approve, Comment or Request changes, with the ticked findings as inline
  comments. After a post, the next PR in the list opens.
- **Review with Claude.** Starts a review of the open PR in the background with the
  `claude` command line and shows its progress. Optional.

## Requirements

- Node 20 or newer
- [`gh`](https://cli.github.com) signed in with an account that can review the repository
- Optional: the [`claude`](https://claude.com/claude-code) command line and a PR review
  skill, for *Review with Claude*

## Quick start

```bash
git clone https://github.com/leonam-paula-fp/pr-reviewer.git
cd pr-reviewer
```

Create `config.local.json` in the project folder (git ignores it):

```json
{
  "repo": "owner/name",
  "ghUser": "your-github-login"
}
```

Then start the app. It opens http://127.0.0.1:4777 in your browser.

```bash
npm start
```

Stop it with Ctrl-C. The server refuses to start until `repo` and `ghUser` are set.

### Try it without any setup

```bash
npm run demo
```

This opens the app on port 4778 with made-up pull requests. Nothing is read from or
sent to GitHub, and *Review with Claude* is simulated, so you can tick, post and
explore freely. It needs no `config.local.json`.

## Configuration

`config.json` holds the defaults. Anything you put in `config.local.json` overrides it
key by key.

| Key | What it is | Default |
|---|---|---|
| `repo` | The repository to review, as `owner/name` | none, required |
| `ghUser` | The GitHub login `gh` is signed in as | none, required |
| `port` | Local port (`PORT` in the environment wins) | `4777` |
| `reviewsDir` | Folder holding the saved review files | `~/.claude/pr-reviews` |
| `claude.command` | The Claude command line to run | `claude` |
| `claude.configDir` | Claude config folder (`CLAUDE_CONFIG_DIR`) | `~/.claude` |
| `claude.cwd` | A checkout of the repository, where the review runs | none |
| `claude.skill` | Name of the review skill the prompt asks for | `pr-review` |
| `claude.extraArgs` | Extra arguments for the command | `["--permission-mode", "auto"]` |
| `claude.timeoutMinutes` | A background review is stopped after this long | `30` |
| `claude.addressSkill` | Skill the *Address comments* prompt asks for | none |
| `claude.stackSkill` | Skill the *Sync with base* prompt asks for on stacked PRs | none |
| `claude.desktopApp` | Claude desktop app that opens *My PRs* sessions, by name | the default `claude://` handler |
| `linear.apiKey` | A Linear personal API key (`LINEAR_API_KEY` in the environment wins). Turns on the ticket status pill in *My PRs* | none, pill off |

Only `repo` and `ghUser` are needed for the inbox and for posting a verdict. The
`claude.*` keys matter only for *Review with Claude* and the Claude actions in *My PRs*.

With `linear.apiKey` set, each row in *My PRs* shows the Linear status of the PR's
ticket. The ticket is the first identifier (`ABC-123`) in the PR title, then the first
`linear.app/.../issue/ABC-123` link in the body, then an identifier in the branch name.
The key only needs read access. Statuses are cached for two minutes.

## Saved review files

Findings come from Markdown files at `<reviewsDir>/<pr-number>/<sha7>.md`, one per
reviewed commit. The app only reads them. A file looks like this:

```markdown
## PR Review: **[Fix the thing](https://github.com/owner/name/pull/123)** (#123)
Branch: `fix/thing` → `main` · author @some-dev · 4 files, +73/−7 · reviewed at `2cc1ee3`
Verdict: **REQUEST CHANGES** — the replace is wrong.

| Severity | Comment (postable verbatim) | File | New-file line |
|---|---|---|---|
| 🔴 High — new id breaks pins | Could we reuse the old id here? | `src/a.ts` | 12 |
| 🟡 Medium — check is inverted | This returns early for the valid case. | `src/b.tsx` | 20–22 |
| 🟢 Low — description is stale | Please update the PR body. | — | body (L12) |

### Summary
0 critical, 1 high, 1 medium, 1 low.
```

Each row of the first table becomes a finding you can tick. The second column is the
comment text that gets posted. Sections such as *Prior findings*, *Already Noted by
Others* and *Summary* are shown but can never be posted. The verdict in the file is a
suggestion; you always choose your own.

Without any review files the app still works as an inbox and for posting a verdict with
a note.

## How it connects to Claude

The app never calls an AI API and holds no API key. It touches Claude in three places.

**Reading review files.** The app parses whatever Markdown files are in `reviewsDir`.
It does not care what wrote them: a scheduled routine, a review you ran by hand, or the
button below.

**The *Review with Claude* button.** The server starts the `claude` command line as a
background process:

- It runs `claude -p "<prompt>"` with the arguments in `claude.extraArgs`.
- It sets `CLAUDE_CONFIG_DIR` to `claude.configDir`, so the run uses that profile's
  sign-in, plugins and skills.
- It runs in `claude.cwd`, a checkout of the repository, so Claude can read the code.
- The prompt asks for the skill named in `claude.skill` on that PR, and tells Claude
  not to ask questions, not to change the working tree and not to post to GitHub.
- Output goes to a log in `data/jobs/`, which the page polls to show progress. When
  the process exits, the app re-reads `reviewsDir` and the new findings appear.

The skill is found and run by Claude Code, not by the app, so the button only works if
that profile is signed in and has the skill installed. If the run fails, the page
offers the prompt to copy and run yourself.

If you normally start Claude through a shell alias that sets a config folder, for
example:

```bash
alias claude-work='CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude'
```

the app cannot use the alias. Leave `claude.command` as `claude` and put the folder in
`claude.configDir`:

```json
{ "claude": { "configDir": "~/.claude-work" } }
```

Claude only writes review files. Posting is always done by the app, after you tick and
confirm.

**The Claude actions in *My PRs*** (*Fix CI*, *Resolve conflicts*, *Address comments*)
do not run in the background. The confirmation shows the full prompt; *Open in Claude
Code* then opens `claude://code/new?q=<prompt>&folder=<claude.cwd>`, which starts a new
session in the Claude desktop app with that prompt filled in and that folder picked.
Nothing runs until you press send there, and you follow, steer and approve the work in
that session. Set `claude.desktopApp` when more than one app handles `claude://`. On
systems other than macOS, copy the prompt from the confirmation instead.

***Sync with base…***, next to the *My PRs* filter, works the same way for all your
open PRs at once. It compares each one with its base on GitHub and lists the ones that
are behind or in conflict, plus PRs stacked on those, parents first. Then it opens one
session whose prompt updates each PR: GitHub's update-branch when there are no
conflicts, and a local merge in a worktree when there are.

## Posting safely

Two rules shaped the posting flow: never post a comment you did not select, and never
post the same thing twice.

- Nothing is ticked and no verdict is chosen when a PR opens.
- *Post review…* shows the exact payload first. On confirm the server rebuilds it and
  refuses if it differs from what you were shown.
- A finding posted from the app is recorded in `data/posted/` and cannot be posted
  again, also after a restart.
- A finding that is already on the PR under your name with the same file, line and text
  is refused.
- A second review at the same commit needs an explicit tick.
- A finding whose line is no longer in the diff goes into the review summary text
  instead of being dropped.
- Each confirmation makes one request to GitHub: a single review, all or nothing.

The server listens on `127.0.0.1` only and rejects requests from any other origin, so
another web page cannot post through it.

## What it writes

| Where | What |
|---|---|
| `data/posted/<pr>.json` | The findings posted from the app |
| `data/jobs/` | Logs of background Claude reviews |
| GitHub | One review per confirmation, nothing else |

`data/` is ignored by git. The app never edits the review files or the repository
checkout.

## Limits

- One repository per running copy.
- Open PRs only. No replying to or resolving threads.
- Built for one person on their own machine: no accounts, no hosting.

## Development

```bash
npm test
```

No build step. Files in `public/` are served fresh on every request, so a page reload
picks up changes; changes to `server.mjs` or `lib/` need a restart.

| Path | |
|---|---|
| `server.mjs` | HTTP server and routes |
| `lib/` | GitHub access, review file parser, diff anchoring, posting guards, Claude runner |
| `public/` | The page: plain HTML, CSS and JavaScript |
| `demo/` | Made-up data for `npm run demo`, and the script that records the demo video (needs `playwright-core`) |
| `test/` | `node:test` suites |
| `docs/design.md` | Why it is built the way it is |
