import assert from "node:assert/strict";
import { test } from "node:test";

import { createMine, mineStatus } from "../lib/mine.mjs";
import { taskPrompt } from "../lib/tasks.mjs";

const base = (over = {}) => ({
  number: 7,
  title: "T",
  url: "u",
  state: "OPEN",
  isDraft: false,
  baseRef: "master",
  headRef: "feat/x",
  headSha: "abc1234",
  updatedAt: "2026-11-27T00:00:00Z",
  author: "me",
  requestedReviewers: [],
  assignees: [],
  latestReviews: [],
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  reviewDecision: "REVIEW_REQUIRED",
  checks: [{ name: "Jest", state: "pass", url: "c", runId: 1 }],
  threads: [],
  ...over,
});

const thread = (logins, resolved = false) => ({
  resolved,
  outdated: false,
  path: "a.ts",
  line: 3,
  total: logins.length,
  comments: logins.map((login) => ({ login, isBot: false, body: "please fix", url: `t-${login}` })),
});

test("a clean PR waits on reviewers and lists who is missing", () => {
  const s = mineStatus(base({ requestedReviewers: ["a"], latestReviews: [{ login: "b", state: "COMMENTED" }] }), { me: "me", team: ["a", "b", "c", "me"] });
  assert.equal(s.group, "waiting");
  assert.deepEqual(s.missingReviewers, ["c"]);
  assert.equal(s.needsAssign, true);
});

test("failing CI, conflicts and unanswered threads each put a PR in Needs you", () => {
  const me = { me: "me" };
  assert.equal(mineStatus(base({ checks: [{ name: "Lint", state: "fail" }] }), me).group, "action");
  assert.equal(mineStatus(base({ mergeable: "CONFLICTING", mergeState: "DIRTY" }), me).group, "action");
  const s = mineStatus(base({ threads: [thread(["rev"]), thread(["rev", "me"]), thread(["rev"], true)] }), me);
  assert.equal(s.group, "action");
  assert.equal(s.openThreads.length, 2);
  assert.equal(s.awaitingMe, 1);
  const replied = mineStatus(base({ threads: [thread(["rev", "me"])] }), me);
  assert.equal(replied.group, "waiting");
});

test("drafts and approved PRs get their own groups", () => {
  assert.equal(mineStatus(base({ isDraft: true, checks: [{ name: "x", state: "fail" }] }), { me: "me" }).group, "draft");
  assert.equal(mineStatus(base({ reviewDecision: "APPROVED" }), { me: "me" }).group, "ready");
});

const fakeGithub = (pr) => {
  const calls = [];
  return {
    calls,
    me: "me",
    myPrs: async () => [pr],
    myPr: async () => pr,
    requestReviewers: async (n, l) => calls.push(["reviewers", n, l]),
    addAssignees: async (n, l) => calls.push(["assign", n, l]),
    updateBranch: async (n, sha) => calls.push(["update", n, sha]),
    rerunFailedJobs: async (id) => calls.push(["rerun", id]),
  };
};

test("Add team requests only the missing reviewers and assigns me once", async () => {
  const github = fakeGithub(base({ requestedReviewers: ["a"] }));
  const mine = createMine({ github, team: ["a", "b", "c"], repo: "o/r" });
  const result = await mine.act(7, "team");
  assert.deepEqual(github.calls, [["reviewers", 7, ["b", "c"]], ["assign", 7, ["me"]]]);
  assert.match(result.message, /@b, @c/);
});

test("Add team does nothing when everything is in place", async () => {
  const github = fakeGithub(base({ requestedReviewers: ["a"], assignees: ["me"] }));
  const mine = createMine({ github, team: ["a"], repo: "o/r" });
  assert.match((await mine.act(7, "team")).message, /Nothing to do/);
  assert.deepEqual(github.calls, []);
});

test("actions refuse other people's PRs, closed PRs, and conflicts for update-branch", async () => {
  const theirs = createMine({ github: fakeGithub(base({ author: "dev" })), repo: "o/r" });
  await assert.rejects(theirs.act(7, "team"), { code: "not_mine" });
  const closed = createMine({ github: fakeGithub(base({ state: "MERGED" })), repo: "o/r" });
  await assert.rejects(closed.act(7, "team"), { code: "not_open" });
  const conflicted = fakeGithub(base({ mergeable: "CONFLICTING" }));
  await assert.rejects(createMine({ github: conflicted, repo: "o/r" }).act(7, "update-branch"), { code: "conflicts" });
  assert.deepEqual(conflicted.calls, []);
  await assert.rejects(theirs.act(7, "nope"), { code: "unknown_action" });
});

test("update-branch passes the head sha so GitHub refuses a moved branch", async () => {
  const github = fakeGithub(base());
  await createMine({ github, repo: "o/r" }).act(7, "update-branch");
  assert.deepEqual(github.calls, [["update", 7, "abc1234"]]);
});

test("Claude tasks open a Claude Code session with a prompt that forbids force-pushing and asks before posting", async () => {
  const pr = base({ checks: [{ name: "Lint", state: "fail", url: "l", runId: 9 }], threads: [thread(["rev"])] });
  const opened = [];
  const runner = { start: () => assert.fail("no background job"), kinds: () => ({}), get: () => null };
  const openSession = async ({ prompt, kind, number }) => (opened.push([number, kind, prompt]), { opened: true });
  const mine = createMine({ github: fakeGithub(pr), runner, openSession, repo: "o/r", addressSkill: "addr" });
  const result = await mine.act(7, "ci");
  assert.match(result.message, /Opened a new Claude Code session/);
  assert.equal(result.job, undefined);
  await mine.act(7, "address");
  await assert.rejects(mine.act(7, "conflicts"), { code: "nothing" });
  assert.deepEqual(opened.map(([n, k]) => [n, k]), [[7, "ci"], [7, "address"]]);
  for (const [, , prompt] of opened) {
    assert.match(prompt, /git checkout --detach origin\/feat\/x/);
    assert.match(prompt, /Never force-push/);
    assert.match(prompt, /Do not merge the PR\. Ask me before you post/);
    assert.doesNotMatch(prompt, /unattended/);
  }
  assert.match(opened[0][2], /- Lint: l/);
  assert.match(opened[1][2], /`addr` skill/);
  assert.match(taskPrompt("conflicts", { pr, repo: "o/r" }), /merge `origin\/master`/);
});

test("a failure to open the desktop app is reported, and detail carries each task's prompt", async () => {
  const pr = base({ checks: [{ name: "Lint", state: "fail", url: "l", runId: 9 }] });
  const openSession = async () => {
    throw new Error("Unable to find application");
  };
  const mine = createMine({ github: fakeGithub(pr), openSession, repo: "o/r" });
  await assert.rejects(mine.act(7, "ci"), { code: "session_failed" });
  const detail = await mine.detail(7);
  assert.deepEqual(Object.keys(detail.prompts).sort(), ["address", "ci", "conflicts"]);
  assert.match(detail.prompts.ci, /- Lint: l/);
});

test("sync lists PRs behind or in conflict, parents before the PRs stacked on them, and skips the rest", async () => {
  const prs = [
    base({ number: 3, headRef: "child", baseRef: "parent", headSha: "c3c3c3c3c3" }),
    base({ number: 2, headRef: "parent", headSha: "p2p2p2p2p2", mergeable: "CONFLICTING", mergeState: "DIRTY" }),
    base({ number: 1, headRef: "fresh", headSha: "f1f1f1f1f1" }),
    base({ number: 4, headRef: "behind", headSha: "b4b4b4b4b4", isDraft: true }),
  ];
  const behind = { p2p2p2p2p2: 5, c3c3c3c3c3: 0, f1f1f1f1f1: 0, b4b4b4b4b4: 2 };
  const github = { ...fakeGithub(prs[0]), myPrs: async () => prs, behindBy: async (_, sha) => behind[sha] };
  const opened = [];
  const mine = createMine({ github, repo: "o/r", stackSkill: "stacks", openSession: async (s) => (opened.push(s), { opened: true }) });
  const plan = await mine.syncPlan();
  assert.deepEqual(plan.prs.map((p) => [p.number, p.parent]), [[2, null], [4, null], [3, 2]]);
  assert.equal(plan.upToDate, 1);
  assert.match(plan.prompt, /- #2 "T", `parent` → `master`, head `p2p2p2p2p`: conflicts with `master`/);
  assert.match(plan.prompt, /- #3 .*stacked on #2: update it after #2 is pushed/);
  assert.match(plan.prompt, /2 commits behind `master`; draft/);
  assert.match(plan.prompt, /`stacks` skill/);
  assert.match(plan.prompt, /repos\/o\/r\/pulls\/<n>\/update-branch -f expected_head_sha=/);
  assert.match(plan.prompt, /Never force-push/);
  assert.match(plan.prompt, /Do not merge any PR\. Ask me before you post/);
  assert.doesNotMatch(plan.prompt, /#1 /);
  assert.equal(plan.prs.find((p) => p.number === 3).parentListed, true);

  const result = await mine.sync(plan.id);
  assert.match(result.message, /update 3 PRs/);
  assert.deepEqual(opened, [{ prompt: plan.prompt, kind: "sync", number: null }]);
  await assert.rejects(mine.sync(plan.id), { code: "stale_plan" });
});

test("a stacked PR behind a parent that is itself up to date is not told to wait for it", async () => {
  const prs = [base({ number: 2, headRef: "parent", headSha: "p" }), base({ number: 3, headRef: "child", baseRef: "parent", headSha: "c" })];
  const github = { ...fakeGithub(prs[0]), myPrs: async () => prs, behindBy: async (_, sha) => (sha === "c" ? 2 : 0) };
  const plan = await createMine({ github, repo: "o/r" }).syncPlan();
  assert.deepEqual(plan.prs.map((p) => [p.number, p.parent, p.parentListed]), [[3, 2, false]]);
  assert.match(plan.prompt, /2 commits behind `parent`; stacked on #2\n/);
});

test("sync with every PR up to date opens nothing", async () => {
  const github = { ...fakeGithub(base()), behindBy: async () => 0 };
  const mine = createMine({ github, repo: "o/r", openSession: async () => assert.fail("no session") });
  const plan = await mine.syncPlan();
  assert.deepEqual(plan.prs, []);
  assert.equal(plan.upToDate, 1);
  await assert.rejects(mine.sync(plan.id), { code: "nothing" });
});

test("the session link carries the prompt and folder the desktop app reads", async () => {
  const { sessionUrl, createSessionOpener } = await import("../lib/session.mjs");
  const url = new URL(sessionUrl({ prompt: "Fix #7 & push", folder: "/repo dir" }));
  assert.equal(url.protocol, "claude:");
  assert.equal(url.host, "code");
  assert.equal(url.pathname, "/new");
  assert.equal(url.searchParams.get("q"), "Fix #7 & push");
  assert.equal(url.searchParams.get("folder"), "/repo dir");
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push([cmd, args]);
    const handlers = {};
    setImmediate(() => handlers.close?.(0));
    return { on: (event, fn) => (handlers[event] = fn), stderr: null };
  };
  const open = createSessionOpener({ app: "Claude (Work)", folder: "/repo", spawn, platform: "darwin" });
  assert.deepEqual(await open({ prompt: "p" }), { url: "claude://code/new?q=p&folder=%2Frepo", opened: true });
  assert.deepEqual(calls, [["open", ["-a", "Claude (Work)", "claude://code/new?q=p&folder=%2Frepo"]]]);
});
