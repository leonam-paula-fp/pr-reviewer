/** Prompts for the Claude Code sessions the app opens on the owner's own PRs. The owner reads the prompt, sends it, and watches the session. */

const ground = ({ pr, repo, ghUser }) =>
  [
    `You are working on PR #${pr.number} in ${repo} ("${pr.title}"), head branch \`${pr.headRef}\`, base \`${pr.baseRef}\`.`,
    "Never work in the main checkout. If this session runs in a worktree of its own, use it; otherwise create one with `git worktree add --detach`. " +
      `In it, \`git fetch origin ${pr.headRef} ${pr.baseRef}\` and \`git checkout --detach origin/${pr.headRef}\`, and install dependencies there if the checks need them.`,
    `Commit with clear messages and push with \`git push origin HEAD:${pr.headRef}\`. Never force-push, and never push to any branch but the PR's. If the push is rejected because the branch moved, fetch, rebase your new commits onto it once and push again; if that conflicts, stop and tell me.`,
    ghUser ? `For \`gh\`, use \`GH_TOKEN=$(gh auth token --user ${ghUser}) gh …\`.` : null,
    "Do not merge the PR. Ask me before you post, reply to, resolve, approve or re-request anything on GitHub.",
  ]
    .filter(Boolean)
    .join(" ");

const finish = "End with a short plain summary: what you changed, the commits you pushed, and anything you could not do.";

export const TASKS = {
  address: {
    label: "Address comments",
    prompt: ({ addressSkill, threads }) =>
      [
        addressSkill
          ? `Address the unresolved review comments on it, following the \`${addressSkill}\` skill's workflow; stop for my OK before any step that posts, replies, resolves or re-requests on GitHub.`
          : "Address the unresolved review comments on it.",
        `Open threads (${threads.length}):`,
        ...threads.map((t) => `- ${t.path}${t.line ? `:${t.line}` : ""} by @${t.by}: ${t.url}`),
        "Read each thread in full with `gh api`. Change the code where the comment is right; leave it where it is not.",
        "In your summary, list every thread with what you did and a one-line reply I could post.",
      ].join("\n"),
  },
  ci: {
    label: "Fix CI",
    prompt: ({ failing }) =>
      [
        "Its CI is failing at the head commit. Failing checks:",
        ...failing.map((c) => `- ${c.name}${c.url ? `: ${c.url}` : ""}`),
        "Read the logs (`gh run view <run id> --log-failed`), find the cause and fix it in code.",
        "If a failure is flaky or has nothing to do with this PR (it also fails on the base branch), change nothing for it and tell me.",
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
