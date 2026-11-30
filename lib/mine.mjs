import { PostError } from "./post.mjs";
import { taskPrompt, TASKS } from "./tasks.mjs";

export const MINE_GROUPS = [
  { id: "action", label: "Needs you" },
  { id: "waiting", label: "Waiting on reviewers" },
  { id: "ready", label: "Approved, ready to merge" },
  { id: "draft", label: "Drafts" },
];

/** Everything the "My PRs" view says about one of the owner's PRs. */
export const mineStatus = (pr, { me, team = [] }) => {
  const failing = pr.checks.filter((c) => c.state === "fail");
  const pending = pr.checks.filter((c) => c.state === "pending");
  const ci = failing.length ? "fail" : pending.length ? "pending" : pr.checks.length ? "pass" : "none";
  const conflicts = pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY";
  const behind = pr.mergeState === "BEHIND";
  const openThreads = pr.threads
    .filter((t) => !t.resolved && t.comments.length)
    .map((t) => {
      const first = t.comments[0];
      const last = t.comments[t.comments.length - 1];
      return {
        path: t.path,
        line: t.line,
        outdated: t.outdated,
        by: first.login,
        isBot: first.isBot,
        url: first.url,
        excerpt: first.body.replace(/\s+/g, " ").slice(0, 200),
        replies: t.total - 1,
        lastBy: last.login,
        awaitingMe: last.login !== me,
      };
    });
  const awaitingMe = openThreads.filter((t) => t.awaitingMe).length;
  const reviewed = new Set(pr.latestReviews.map((r) => r.login));
  const missingReviewers = team.filter((login) => login !== me && login !== pr.author && !pr.requestedReviewers.includes(login) && !reviewed.has(login));
  const needsAssign = !pr.assignees.includes(me);
  const changesRequested = pr.reviewDecision === "CHANGES_REQUESTED";

  let group = "waiting";
  if (pr.isDraft) group = "draft";
  else if (ci === "fail" || conflicts || awaitingMe || changesRequested) group = "action";
  else if (pr.reviewDecision === "APPROVED" && ci !== "pending") group = "ready";

  return {
    group,
    ci,
    failing,
    pending: pending.length,
    passed: pr.checks.filter((c) => c.state === "pass").length,
    conflicts,
    behind,
    mergeable: pr.mergeable,
    mergeState: pr.mergeState,
    reviewDecision: pr.reviewDecision,
    openThreads,
    awaitingMe,
    missingReviewers,
    needsAssign,
  };
};

export const createMine = ({ github, runner, openSession, team = [], assignSelf = true, addressSkill = "", repo, now = () => Date.now() }) => {
  const me = github.me;
  let cache = null;
  const busy = new Set();

  const summary = (pr, jobs) => ({
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author: pr.author,
    isDraft: pr.isDraft,
    baseRef: pr.baseRef,
    headRef: pr.headRef,
    headSha: pr.headSha,
    updatedAt: pr.updatedAt,
    createdAt: pr.createdAt,
    requestedReviewers: pr.requestedReviewers,
    assignees: pr.assignees,
    reviews: pr.latestReviews.filter((r) => r.login !== me),
    status: mineStatus(pr, { me, team }),
    job: jobs[pr.number] ?? null,
  });

  const promptFor = (kind, pr, status) => taskPrompt(kind, { pr, repo, ghUser: me, addressSkill, threads: status.openThreads, failing: status.failing });

  const runTask = async (kind, pr, status) => {
    if (!openSession) throw new PostError("no_session", "Opening a Claude Code session is not set up.");
    const prompt = promptFor(kind, pr, status);
    let opened;
    try {
      ({ opened } = await openSession({ prompt, kind, number: pr.number }));
    } catch (error) {
      throw new PostError("session_failed", `Could not open the Claude desktop app: ${error.message}`);
    }
    return {
      message: opened
        ? `Opened a new Claude Code session for "${TASKS[kind].label}" on #${pr.number}. Check the prompt there and press send.`
        : "This system cannot open the Claude desktop app. Copy the prompt from the dialog into a Claude Code session.",
      prompt,
    };
  };

  const actions = {
    async team(pr, status) {
      const done = [];
      if (status.missingReviewers.length) {
        await github.requestReviewers(pr.number, status.missingReviewers);
        done.push(`requested ${status.missingReviewers.map((l) => `@${l}`).join(", ")}`);
      }
      if (assignSelf && status.needsAssign) {
        await github.addAssignees(pr.number, [me]);
        done.push("assigned you");
      }
      return { message: done.length ? `Done: ${done.join(" and ")}.` : "Nothing to do: the reviewers are already there and you are assigned." };
    },
    async "update-branch"(pr, status) {
      if (status.conflicts) throw new PostError("conflicts", `The branch conflicts with ${pr.baseRef}, so GitHub cannot update it. Resolve the conflicts instead.`);
      try {
        await github.updateBranch(pr.number, pr.headSha);
      } catch (error) {
        throw new PostError("github_error", `GitHub could not update the branch: ${error.message}`);
      }
      return { message: `Merging ${pr.baseRef} into ${pr.headRef} on GitHub. CI will run again.` };
    },
    async rerun(pr, status) {
      const runIds = [...new Set(status.failing.map((c) => c.runId).filter(Boolean))];
      if (!runIds.length) throw new PostError("no_runs", "None of the failing checks is a GitHub Actions run that can be re-run from here.");
      for (const id of runIds) await github.rerunFailedJobs(id);
      return { message: `Re-running the failed jobs of ${runIds.length} workflow run${runIds.length === 1 ? "" : "s"}.` };
    },
    async address(pr, status) {
      if (!status.openThreads.length) throw new PostError("nothing", "There are no unresolved comments.");
      return runTask("address", pr, status);
    },
    async ci(pr, status) {
      if (!status.failing.length) throw new PostError("nothing", "No check is failing.");
      return runTask("ci", pr, status);
    },
    async conflicts(pr, status) {
      if (!status.conflicts && !status.behind && !(await github.behindBy?.(pr.baseRef, pr.headSha))) throw new PostError("nothing", `The branch has no conflicts with ${pr.baseRef}.`);
      return runTask("conflicts", pr, status);
    },
  };

  const tasks = Object.fromEntries(Object.entries(TASKS).map(([id, t]) => [id, t.label]));

  return {
    actions: Object.keys(actions),
    tasks,

    async list({ refresh = false } = {}) {
      if (!github.myPrs) return { me, team, fetchedAt: now(), prs: [] };
      if (refresh || !cache || now() - cache.at > 60_000) cache = { at: now(), prs: await github.myPrs() };
      const jobs = runner?.kinds?.() ?? {};
      const prs = cache.prs.map((pr) => summary(pr, jobs)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { me, team, fetchedAt: cache.at, prs };
    },

    async detail(number) {
      const pr = await github.myPr(number);
      const behindBy = github.behindBy ? await github.behindBy(pr.baseRef, pr.headSha) : null;
      const status = mineStatus(pr, { me, team });
      return {
        me,
        team,
        assignSelf,
        tasks,
        prompts: Object.fromEntries(Object.keys(TASKS).map((kind) => [kind, promptFor(kind, pr, status)])),
        pr: { ...summary(pr, runner?.kinds?.() ?? {}), changedFiles: pr.changedFiles, additions: pr.additions, deletions: pr.deletions, checks: pr.checks, behindBy },
        job: runner?.get(number) ?? null,
      };
    },

    async act(number, action) {
      if (!actions[action]) throw new PostError("unknown_action", `Unknown action: ${action}`);
      if (busy.has(number)) throw new PostError("in_flight", "Another action on this PR is still running.");
      busy.add(number);
      try {
        const pr = await github.myPr(number);
        if (pr.state !== "OPEN") throw new PostError("not_open", `This PR is ${pr.state.toLowerCase()}.`);
        if (pr.author !== me) throw new PostError("not_mine", "This PR is not yours.");
        const result = await actions[action](pr, mineStatus(pr, { me, team }));
        cache = null;
        return result;
      } finally {
        busy.delete(number);
      }
    },
  };
};
