# PR Reviewer

One screen for the PR reviews a scheduled Claude review routine produces: every open PR
waiting on you, why it is there, who already reviewed, the routine's findings with tick
boxes, and one button that posts the ticked comments as a single GitHub review.

Design and the reasons behind it: [docs/design.md](docs/design.md).

## Run

```bash
npm start
```

Opens http://127.0.0.1:4777. Local only. Stop it with Ctrl-C.

Needs Node 20+, `gh` signed in as the account in `ghUser`, and, for "Review with
Claude", the `claude` command line signed in under `claude.configDir`.

## Configure

`config.json` holds the defaults. Put this machine's values in `config.local.json` next
to it (ignored by git); it overrides `config.json` key by key:

```json
{
  "repo": "owner/name",
  "ghUser": "your-github-login",
  "reviewsDir": "~/.claude/pr-reviews",
  "claude": { "configDir": "~/.claude", "cwd": "~/path/to/repo-checkout", "skill": "pr-review" }
}
```

The server refuses to start until `repo` and `ghUser` are set.

## What it reads and writes

| | |
|---|---|
| Reads | `<reviewsDir>/<pr>/<sha7>.md` (written by the review skill) and GitHub through `gh` |
| Writes | `data/posted/<pr>.json` (what was posted from here), `data/jobs/` (Claude review logs) |
| Posts | one `POST pulls/<n>/reviews` per confirmation, nothing else |

## Posting rules

- Nothing is ticked and no verdict is chosen when a PR opens.
- "Post review…" shows the exact payload. The server re-builds it on confirm and refuses
  if it differs from what was shown.
- A finding that was posted from here, or that is already on the PR under your name with
  the same file, line and text, cannot be posted again.
- A second review at the same commit needs an explicit tick.
- Findings whose line is not in the current diff go into the review summary text.
- After a review is posted, the next PR down the list opens.

## Tests

```bash
npm test
```
