import assert from "node:assert/strict";
import { test } from "node:test";

import { createLinear, pickTicket, ticketIds } from "../lib/linear.mjs";
import { createMine } from "../lib/mine.mjs";

test("ticket ids come from the title first, then Linear links in the body, then the branch", () => {
  assert.deepEqual(
    ticketIds({
      title: "ABC-12: ABC-13, ABC-14: Show assets",
      body: "Closes https://linear.app/acme/issue/XYZ-9/some-slug",
      headRef: "feature/abc-12-show-assets",
    }),
    ["ABC-12", "ABC-13", "ABC-14", "XYZ-9"],
  );
  assert.deepEqual(ticketIds({ title: "Fix: refresh the lint baseline", headRef: "fix/ABC-1122-notes" }), ["ABC-1122"]);
  assert.deepEqual(ticketIds({ title: "Bump to SDK 57", headRef: "feature/wave-7-memoise-abc-736" }), ["WAVE-7", "ABC-736"]);
  assert.deepEqual(ticketIds({ title: "covers utf-8 and e2e-3 cases", headRef: "main" }), []);
});

const fakeFetch = (issues, calls) => async (url, init) => {
  const { variables } = JSON.parse(init.body);
  calls.push({ url, auth: init.headers.authorization, filter: variables.filter });
  const wanted = variables.filter.number.in.map((n) => `${variables.filter.team.key.eq}-${n}`);
  return { ok: true, status: 200, json: async () => ({ data: { issues: { nodes: issues.filter((i) => wanted.includes(i.identifier)) } } }) };
};

const issue = (identifier, name, type, color = "#f2c94c") => ({ identifier, title: `Title of ${identifier}`, url: `https://linear.app/acme/issue/${identifier}`, state: { name, type, color } });

test("lookup sends one plain filter per team, sends the key, caches found and missing tickets", async () => {
  const calls = [];
  let clock = 0;
  const linear = createLinear({ apiKey: "lin_api_x", fetchImpl: fakeFetch([issue("ABC-1", "In Review", "started")], calls), now: () => clock });
  const first = await linear.lookup(["ABC-1", "ABC-2", "XYZ-3"]);
  assert.equal(first.get("ABC-1").state, "In Review");
  assert.equal(first.get("ABC-2"), null);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, "lin_api_x");
  assert.deepEqual(
    calls.map((c) => c.filter),
    [
      { team: { key: { eq: "ABC" } }, number: { in: [1, 2] } },
      { team: { key: { eq: "XYZ" } }, number: { in: [3] } },
    ],
  );

  await linear.lookup(["ABC-1", "ABC-2"]);
  assert.equal(calls.length, 2, "served from cache");
  clock = 10 * 60_000;
  await linear.lookup(["ABC-1"]);
  assert.equal(calls.length, 3, "re-read after the cache expires");
});

test("without a key Linear is off, and an error keeps the last known state", async () => {
  assert.equal(createLinear({}).enabled, false);
  assert.equal((await createLinear({}).lookup(["ABC-1"])).size, 0);

  let fail = false;
  let clock = 0;
  const calls = [];
  const ok = fakeFetch([issue("ABC-1", "Done", "completed")], calls);
  const linear = createLinear({
    apiKey: "k",
    now: () => clock,
    fetchImpl: async (...args) => (fail ? { ok: false, status: 401, json: async () => ({ errors: [{ message: "Authentication required" }] }) } : ok(...args)),
  });
  await linear.lookup(["ABC-1"]);
  fail = true;
  clock = 10 * 60_000;
  const again = await linear.lookup(["ABC-1", "ABC-2"]);
  assert.equal(again.get("ABC-1").state, "Done");
  assert.equal(again.has("ABC-2"), false);
  assert.equal(linear.lastError, "Authentication required");
});

test("pickTicket skips ids Linear does not know", () => {
  const tickets = new Map([["WAVE-7", null], ["ABC-736", { id: "ABC-736" }]]);
  assert.equal(pickTicket(["WAVE-7", "ABC-736"], tickets).id, "ABC-736");
  assert.equal(pickTicket(["WAVE-7"], tickets), null);
});

test("My PRs rows and detail carry the linked ticket", async () => {
  const pr = {
    number: 7, title: "ABC-5: Do it", body: "", url: "u", state: "OPEN", isDraft: false, baseRef: "master", headRef: "feat/abc-5", headSha: "abc1234",
    updatedAt: "2026-11-27T00:00:00Z", author: "me", requestedReviewers: [], assignees: ["me"], latestReviews: [],
    mergeable: "MERGEABLE", mergeState: "CLEAN", reviewDecision: "REVIEW_REQUIRED", checks: [], threads: [],
  };
  const github = { me: "me", myPrs: async () => [pr], myPr: async () => pr };
  const linear = createLinear({ apiKey: "k", fetchImpl: fakeFetch([issue("ABC-5", "In QA", "started", "#5e6ad2")], []) });
  const mine = createMine({ github, linear, repo: "o/r" });
  const list = await mine.list();
  assert.deepEqual(list.prs[0].ticket, { id: "ABC-5", title: "Title of ABC-5", url: "https://linear.app/acme/issue/ABC-5", state: "In QA", type: "started", color: "#5e6ad2" });
  assert.deepEqual(list.linear, { enabled: true, error: null });
  assert.equal((await mine.detail(7)).pr.ticket.state, "In QA");

  const off = await createMine({ github, repo: "o/r" }).list();
  assert.equal(off.prs[0].ticket, null);
});
