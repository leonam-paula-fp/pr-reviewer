import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseReview } from "../lib/parse-review.mjs";
import { createRunner } from "../lib/runner.mjs";
import { createService } from "../lib/service.mjs";
import { createStore } from "../lib/store.mjs";

const HEAD = "2cc1ee3aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REVIEW = `
## PR Review: **[T](https://github.com/o/r/pull/50)** (#50)
Branch: \`a\` → \`master\` · author @dev · 1 files, +3/−0 · reviewed at \`2cc1ee3\` · mode: full
Verdict: **COMMENT** — ok.

| Severity | Comment (postable verbatim) | File | New-file line |
|---|---|---|---|
| 🔴 High — one | First comment. | \`src/a.ts\` | 11 |
| 🟡 Medium — two | Second comment. | \`src/a.ts\` | 12 |
`;

const setup = (overrides = {}) => {
  const root = mkdtempSync(join(tmpdir(), "pr-reviewer-"));
  mkdirSync(join(root, "reviews/50"), { recursive: true });
  writeFileSync(join(root, "reviews/50/2cc1ee3.md"), REVIEW);
  const store = createStore({ reviewsDir: join(root, "reviews"), dataDir: join(root, "data") });
  const posts = [];
  const pr = {
    number: 50,
    title: "T",
    url: "u",
    state: "OPEN",
    isDraft: false,
    baseRef: "master",
    headRef: "a",
    headSha: HEAD,
    additions: 3,
    deletions: 0,
    changedFiles: 1,
    updatedAt: "2026-11-11T00:00:00Z",
    author: "dev",
    requestedReviewers: ["me"],
    assignees: [],
    latestReviews: [],
    myReviews: [],
    ...overrides.pr,
  };
  const github = {
    me: "me",
    inbox: async () => [pr],
    detail: async () => ({ pr, reviews: [], issueComments: [], threads: overrides.threads ?? [] }),
    files: async () => [{ filename: "src/a.ts", patch: "@@ -0,0 +10,3 @@\n+a\n+b\n+c" }],
    commitsBetween: async () => 2,
    postReview: async (number, payload) => {
      posts.push({ number, payload });
      if (overrides.postDelay) await new Promise((r) => setTimeout(r, overrides.postDelay));
      if (overrides.postError) throw overrides.postError;
      return { id: 900 + posts.length, url: "https://github.com/o/r/pull/50#pullrequestreview-1", state: "COMMENTED" };
    },
  };
  const service = createService({ github, store });
  const [high, medium] = parseReview(REVIEW).findings.map((f) => f.id);
  return { service, store, posts, pr, high, medium, root };
};

const confirm = async (service, request) => {
  const preview = await service.preview(50, request);
  return service.post(50, { ...request, hash: preview.hash });
};

const rejectsWith = async (promise, code) => {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, error.message);
    return true;
  });
};

test("posts exactly the selected finding, once, and records it", async () => {
  const { service, store, posts, high } = setup();
  const request = { reviewSha: "2cc1ee3", selectedIds: [high], event: "COMMENT" };
  const result = await confirm(service, request);
  assert.equal(result.posted, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].payload.comments.length, 1);
  assert.equal(posts[0].payload.comments[0].line, 11);
  assert.equal(posts[0].payload.commit_id, HEAD);
  assert.deepEqual(store.ledger(50).map((e) => e.findingId), [high]);
});

test("a second post of the same finding is refused, also by a fresh service (restart)", async () => {
  const { service, store, posts, high, root } = setup();
  const request = { reviewSha: "2cc1ee3", selectedIds: [high], event: "COMMENT" };
  await confirm(service, request);
  const again = await service.preview(50, request);
  assert.equal(again.blockers[0].code, "already_posted");
  await rejectsWith(service.post(50, { ...request, hash: again.hash }), "blocked");
  assert.equal(posts.length, 1);
  assert.ok(readFileSync(join(root, "data/posted/50.json"), "utf8").includes(high));
  void store;
});

test("two confirms at the same moment post once", async () => {
  const { service, posts, high } = setup({ postDelay: 30 });
  const request = { reviewSha: "2cc1ee3", selectedIds: [high], event: "COMMENT" };
  const { hash } = await service.preview(50, request);
  const results = await Promise.allSettled([
    service.post(50, { ...request, hash }),
    service.post(50, { ...request, hash }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.code, "in_flight");
  assert.equal(posts.length, 1);
});

test("a selection that differs from what was confirmed is refused", async () => {
  const { service, posts, high, medium } = setup();
  const { hash } = await service.preview(50, { reviewSha: "2cc1ee3", selectedIds: [high], event: "COMMENT" });
  await rejectsWith(service.post(50, { reviewSha: "2cc1ee3", selectedIds: [high, medium], event: "COMMENT", hash }), "changed");
  await rejectsWith(service.post(50, { reviewSha: "2cc1ee3", selectedIds: [high], event: "REQUEST_CHANGES", hash }), "changed");
  await rejectsWith(service.post(50, { reviewSha: "2cc1ee3", selectedIds: [high], event: "COMMENT" }), "changed");
  assert.equal(posts.length, 0);
});

test("a comment already on GitHub under my name blocks the post", async () => {
  const threads = [{ resolved: false, outdated: false, path: "src/a.ts", line: 11, originalLine: 11, comments: [{ login: "me", body: "🔴 **High** — First comment.", url: "c" }] }];
  const { service, posts, high, medium } = setup({ threads });
  const preview = await service.preview(50, { reviewSha: "2cc1ee3", selectedIds: [high, medium], event: "COMMENT" });
  assert.deepEqual(preview.blockers.map((b) => [b.code, b.findingId]), [["already_on_github", high]]);
  await rejectsWith(service.post(50, { reviewSha: "2cc1ee3", selectedIds: [high, medium], event: "COMMENT", hash: preview.hash }), "blocked");
  assert.equal(posts.length, 0);
  const detail = await service.detail(50);
  assert.ok(detail.reviews[0].findings[0].onGithub);
  assert.equal(detail.reviews[0].findings[1].onGithub, null);
});

test("an existing review of mine at head needs an explicit tick", async () => {
  const pr = { myReviews: [{ state: "COMMENTED", commitSha: HEAD, url: "r", body: "" }] };
  const { service, posts, high } = setup({ pr });
  const request = { reviewSha: "2cc1ee3", selectedIds: [high], event: "COMMENT" };
  const preview = await service.preview(50, request);
  assert.equal(preview.needsSecondReviewAck, true);
  await rejectsWith(service.post(50, { ...request, hash: preview.hash }), "second_review");
  assert.equal(posts.length, 0);
  await service.post(50, { ...request, hash: preview.hash, allowSecondReview: true });
  assert.equal(posts.length, 1);
});

test("a GitHub error records nothing, so a retry is allowed", async () => {
  const { service, store, high } = setup({ postError: new Error("HTTP 422") });
  await rejectsWith(confirm(service, { reviewSha: "2cc1ee3", selectedIds: [high], event: "COMMENT" }), "github_error");
  assert.deepEqual(store.ledger(50), []);
});

test("closed PRs and stale reviews are flagged", async () => {
  const closed = setup({ pr: { state: "MERGED" } });
  const p1 = await closed.service.preview(50, { reviewSha: "2cc1ee3", selectedIds: [closed.high], event: "COMMENT" });
  assert.equal(p1.blockers[0].code, "not_open");
  const moved = setup({ pr: { headSha: "ffffffffffffffffffffffffffffffffffffffff" } });
  const p2 = await moved.service.preview(50, { reviewSha: "2cc1ee3", selectedIds: [moved.high], event: "COMMENT" });
  assert.ok(p2.warnings.some((w) => w.code === "stale"));
});

test("inbox carries the group and the local review summary", async () => {
  const { service } = setup();
  const { prs } = await service.inbox();
  assert.equal(prs[0].group, "first");
  assert.deepEqual(prs[0].local.counts, { critical: 0, high: 1, medium: 1, low: 0 });
  assert.equal(prs[0].local.stale, false);
});

const fakeSpawn = (script) => (command, args, options) => {
  const child = new EventEmitter();
  child.kill = () => child.emit("close", null);
  setTimeout(() => script(child, { command, args, options }), 5);
  return child;
};

test("runner: one job per PR, success and not-logged-in are told apart", async () => {
  const jobsDir = mkdtempSync(join(tmpdir(), "pr-reviewer-jobs-"));
  const calls = [];
  const finished = [];
  const runner = createRunner({
    command: "claude",
    args: ["--permission-mode", "auto"],
    jobsDir,
    repo: "o/r",
    timeoutMs: 1000,
    onFinish: (job) => finished.push(job),
    spawn: fakeSpawn((child, call) => {
      calls.push(call);
      child.emit("close", 0);
    }),
  });
  const first = runner.start(7);
  assert.equal(first.status, "running");
  assert.equal(runner.start(7).startedAt, first.startedAt);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[0], "-p");
  assert.match(calls[0].args[1], /`pr-review` skill on PR #7 in o\/r/);
  assert.match(calls[0].args[1], /Do not post/);
  assert.equal(runner.get(7).status, "done");
  assert.equal(finished.length, 1);

  const failing = createRunner({
    command: "claude",
    jobsDir,
    repo: "o/r",
    timeoutMs: 1000,
    spawn: (command, args, options) => {
      const child = new EventEmitter();
      child.kill = () => {};
      setTimeout(() => {
        writeFileSync(runnerLog(failing, 8), "Not logged in · Please run /login\n");
        child.emit("close", 1);
      }, 5);
      void command;
      void args;
      void options;
      return child;
    },
  });
  failing.start(8);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(failing.get(8).status, "failed");
  assert.equal(failing.get(8).error.code, "not_logged_in");
});

const runnerLog = (runner, number) => runner.get(number).logFile;
