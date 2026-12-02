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

const syncState = (pr) => {
  const parts = [];
  if (pr.conflicts) parts.push(`conflicts with \`${pr.baseRef}\``);
  else if (pr.behindBy) parts.push(`${pr.behindBy} commit${pr.behindBy === 1 ? "" : "s"} behind \`${pr.baseRef}\``);
  else if (pr.behindBy == null) parts.push(`not compared with \`${pr.baseRef}\``);
  if (pr.parent) parts.push(pr.parentListed ? `stacked on #${pr.parent}: update it after #${pr.parent} is pushed` : `stacked on #${pr.parent}`);
  if (pr.isDraft) parts.push("draft");
  return parts.join("; ");
};

/** One session that brings every listed PR up to date with its base: GitHub's update-branch where it can, a local merge where it cannot. */
export const syncPrompt = ({ prs, repo, ghUser, stackSkill, readAt }) =>
  [
    `Bring my open pull requests in ${repo} up to date with their base branches.${readAt ? ` This list was read at ${readAt}; re-check each PR live before you touch it and skip any that is already up to date.` : ""}`,
    `PRs, in the order to work them (a parent before the PRs stacked on it):\n${prs
      .map((pr) => `- #${pr.number} "${pr.title}", \`${pr.headRef}\` → \`${pr.baseRef}\`, head \`${pr.headSha.slice(0, 9)}\`: ${syncState(pr)}`)
      .join("\n")}`,
    [
      ghUser ? `For \`gh\`, use \`GH_TOKEN=$(gh auth token --user ${ghUser}) gh … --repo ${repo}\`.` : `For \`gh\`, pass \`--repo ${repo}\`.`,
      stackSkill ? `For a PR whose base is not the default branch, or whose parent PR was squash-merged, follow the \`${stackSkill}\` skill.` : null,
    ]
      .filter(Boolean)
      .join(" "),
    [
      "For each PR:",
      "1. Check it live (`gh pr view <n> --json mergeable,mergeStateStatus,baseRefName,headRefOid`) and how far behind its base it is.",
      `2. No conflicts: update it on GitHub with \`gh api -X PUT repos/${repo}/pulls/<n>/update-branch -f expected_head_sha=<head sha>\`. GitHub makes the merge commit and CI runs on it. Nothing to do locally.`,
      "3. Conflicts: never in the main checkout. Use a worktree of its own, detached at `origin/<head>`, with dependencies available for the checks. Run `git merge --no-ff --no-commit origin/<base>` (a merge, never a rebase of pushed commits). Resolve each conflict so both sides' intent survives: read the base-side change first (`git log -p origin/<head>..origin/<base> -- <file>`), and never take one side wholesale without checking what it drops. Regenerate generated files (lockfiles, lint baselines, generated types) with the project's own command instead of hand-merging them.",
      "4. After a local merge, look for what conflict markers do not show:",
      "   - Leaks: every file that now differs from `origin/<base>` must be one this PR changed (`git diff --name-only $(git merge-base origin/<head> origin/<base>) origin/<head>`). When a parent PR was squash-merged into the base, its old commits on this branch can leave duplicated code in files that merged cleanly.",
      "   - Dropped base work: code the base added inside something this PR moved, deleted or wrapped (a file it deleted, a memoised callback whose dependency list now misses a new value). Port it.",
      "   - Lint ratchets or baselines the merge changed.",
      "5. Run the type check, lint and the tests related to the changed files on the merged tree. Judge by new failures only: if something fails, check whether it fails on the base too. A PR whose base is not the default branch may get no tests or lint in CI, so run them in full for it.",
      '6. Commit the merge ("Merge <base> into <head>", with a line for each hand resolution). Confirm `git merge-base --is-ancestor origin/<head> HEAD`, then `git push origin HEAD:refs/heads/<head>`. Never force-push, and push only to that PR\'s branch.',
      "7. Once a parent is pushed, update the PRs stacked on it against the parent's new tip, with the same steps.",
      "If a resolution needs a product decision you cannot make from the code, stop on that PR, leave it unpushed, tell me, and go on with the others.",
    ].join("\n"),
    "Do not merge any PR. Ask me before you post, reply to, resolve, approve or re-request anything on GitHub.",
    "Remove the worktrees you created. End with a table: PR, what you did (GitHub update, local merge, or skipped and why), the conflicts you resolved and how, the checks you ran with their results, and the commit you pushed.",
  ].join("\n\n");
