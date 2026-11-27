/** Prompts for the jobs Claude runs on the owner's own PRs. Every job works in its own worktree and pushes to the PR branch. */

const ground = ({ pr, repo, ghUser, scratchDir }) =>
  [
    `You are working on PR #${pr.number} in ${repo} ("${pr.title}"), head branch \`${pr.headRef}\`, base \`${pr.baseRef}\`.`,
    "You are unattended: do not ask questions.",
    `Work only in a new git worktree: \`git fetch origin ${pr.headRef} ${pr.baseRef}\`, then \`git worktree add --detach ${scratchDir}/wt origin/${pr.headRef}\`, and do everything inside it. ` +
      "If the worktree needs dependencies installed to run checks, install them there. Remove it with `git worktree remove --force` when you are done.",
    "Never touch the current checkout's working tree, and never push to any branch but the PR's.",
    `Commit with clear messages and push with \`git push origin HEAD:${pr.headRef}\`. Never force-push. If the push is rejected because the branch moved, fetch, rebase your new commits onto it once and push again; if that conflicts, stop and say so.`,
    ghUser ? `For \`gh\`, use \`GH_TOKEN=$(gh auth token --user ${ghUser}) gh …\`.` : null,
    "Do not merge the PR. Do not post, reply to, resolve, approve or re-request anything on GitHub.",
  ]
    .filter(Boolean)
    .join(" ");

const finish = "End with a short plain summary: what you changed, the commits you pushed, and anything you could not do.";

export const TASKS = {
  address: {
    label: "Address comments",
    prompt: ({ pr, addressSkill, threads }) =>
      [
        addressSkill
          ? `Address the unresolved review comments on it, following the \`${addressSkill}\` skill's workflow but skipping every step that posts, replies, resolves or re-requests on GitHub.`
          : "Address the unresolved review comments on it.",
        `Open threads (${threads.length}):`,
        ...threads.map((t) => `- ${t.path}${t.line ? `:${t.line}` : ""} by @${t.by}: ${t.url}`),
        "Read each thread in full with `gh api`. Change the code where the comment is right; leave it where it is not.",
        "In your summary, list every thread with what you did and a one-line reply the author could post.",
      ].join("\n"),
  },
  ci: {
    label: "Fix CI",
    prompt: ({ failing }) =>
      [
        "Its CI is failing at the head commit. Failing checks:",
        ...failing.map((c) => `- ${c.name}${c.url ? `: ${c.url}` : ""}`),
        "Read the logs (`gh run view <run id> --log-failed`), find the cause and fix it in code.",
        "If a failure is flaky or has nothing to do with this PR (it also fails on the base branch), change nothing for it and say so.",
      ].join("\n"),
  },
  conflicts: {
    label: "Resolve conflicts",
    prompt: ({ pr }) =>
      [
        `Bring the branch up to date with \`${pr.baseRef}\`: merge \`origin/${pr.baseRef}\` into it (a merge commit, no rebase).`,
        "Resolve every conflict so both sides' intent survives: read the base-side change before choosing, and never take one side wholesale without checking what it drops.",
        "Then run the type check and lint on the files you touched, fix what the merge broke, and commit and push the merge.",
      ].join("\n"),
  },
};

export const taskPrompt = (kind, context) => [ground(context), TASKS[kind].prompt(context), finish].join("\n\n");
