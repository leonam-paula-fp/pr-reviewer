import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../lib/config.mjs";
import { classifyPr } from "../lib/classify.mjs";
import { anchorFinding, buildFileIndex, parsePatch } from "../lib/diff.mjs";
import { parseReview } from "../lib/parse-review.mjs";
import { buildReview, ledgerConflicts, PostError, remoteDuplicates } from "../lib/post.mjs";
import { expandHome, REVIEW_FILE } from "../lib/store.mjs";

const REVIEWS_ROOT = expandHome(loadConfig(join(dirname(fileURLToPath(import.meta.url)), "..")).reviewsDir);

const SAMPLE = `
---

## PR Review: **[ABC-1 — Fix the thing](https://github.com/acme/app/pull/4999)** (#4999)
Branch: \`fix/ABC-1\` → \`master\` · author @some-dev · 4 files, +737/−7 · reviewed at \`2cc1ee3\` · mode: delta since \`39e2e51\`
Verdict: **REQUEST CHANGES** — the replace is wrong.

| Severity | Comment (postable verbatim) | File | New-file line |
|---|---|---|---|
| 🔴 High — new id breaks pins | Could we use \`overupload\` instead? | \`src/a.ts\` | 12 |
| 🟡 Medium — \`a || b\` is wrong | The check \`x || y\` and a \\| pipe | \`src/b.tsx\` | 20–22 |
| 🟢 Low — description is stale | Please update the body. | — | body (L12) |
| 🟢 Low — trailing cell | Nit. | \`src/c.ts\` | 66 |

### Prior findings
- [src/a.ts:1] old one — **resolved**

### Already Noted by Others
| 🔴 High — not mine | should not be parsed | \`src/z.ts\` | 1 |

### Summary
0 critical, 1 high, 1 medium, 2 low.

Saved: \`~/.claude/pr-reviews/4999/2cc1ee3.md\`
`;

const PATCH = [
  "@@ -1,3 +10,5 @@ header",
  " context10",
  "+added11",
  "+added12",
  "-removed",
  " context13",
  "@@ -40,2 +20,3 @@",
  " c20",
  "+a21",
  " c22",
].join("\n");

const fileIndex = buildFileIndex([
  { filename: "src/a.ts", patch: PATCH },
  { filename: "src/b.tsx", patch: PATCH },
  { filename: "src/c.ts", patch: PATCH },
]);

test("parses the header, verdict and mode", () => {
  const r = parseReview(SAMPLE);
  assert.equal(r.kind, "review");
  assert.equal(r.number, 4999);
  assert.equal(r.title, "ABC-1 — Fix the thing");
  assert.equal(r.url, "https://github.com/acme/app/pull/4999");
  assert.equal(r.author, "some-dev");
  assert.equal(r.baseRef, "master");
  assert.deepEqual([r.files, r.additions, r.deletions], [4, 737, 7]);
  assert.equal(r.reviewedSha, "2cc1ee3");
  assert.equal(r.mode, "delta");
  assert.equal(r.deltaSince, "39e2e51");
  assert.equal(r.verdict, "REQUEST_CHANGES");
});

test("only table rows above the first section are findings", () => {
  const r = parseReview(SAMPLE);
  assert.equal(r.findings.length, 4);
  assert.deepEqual(r.findings.map((f) => f.severity), ["high", "medium", "low", "low"]);
  assert.ok(!r.findings.some((f) => f.path === "src/z.ts"));
});

test("pipes inside a comment do not shift the file and line cells", () => {
  const f = parseReview(SAMPLE).findings[1];
  assert.equal(f.path, "src/b.tsx");
  assert.equal(f.startLine, 20);
  assert.equal(f.line, 22);
  assert.match(f.comment, /x \|\| y/);
  assert.match(f.comment, /a \| pipe/);
  assert.equal(f.why, "`a || b` is wrong");
});

test("body rows and a trailing empty cell", () => {
  const [, , body, trailing] = parseReview(SAMPLE).findings;
  assert.equal(body.bodyOnly, true);
  assert.equal(body.path, null);
  assert.equal(trailing.path, "src/c.ts");
  assert.equal(trailing.line, 66);
});

test("sections are read-only text and the summary is split out", () => {
  const r = parseReview(SAMPLE);
  assert.deepEqual(r.sections.map((s) => s.name), ["Prior findings", "Already Noted by Others"]);
  assert.match(r.summary, /1 high/);
  assert.ok(!r.summary.includes("Saved:"));
});

test("finding ids are stable and unique", () => {
  const a = parseReview(SAMPLE).findings.map((f) => f.id);
  const b = parseReview(SAMPLE).findings.map((f) => f.id);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, a.length);
});

test("self-reviews are recognised", () => {
  const r = parseReview("## Self-review: **[T](https://github.com/o/r/pull/7)** (#7)\nBranch: `a` → `b` · author @me · 1 files, +1/−0 · reviewed at `abc1234` · mode: self\n");
  assert.equal(r.kind, "self");
  assert.equal(r.verdict, null);
});

test("every saved review file the app reads on this machine parses", { skip: !existsSync(REVIEWS_ROOT) }, () => {
  const root = REVIEWS_ROOT;
  let files = 0;
  for (const dir of readdirSync(root)) {
    if (!/^\d+$/.test(dir)) continue;
    for (const name of readdirSync(join(root, dir)).filter((n) => REVIEW_FILE.test(n))) {
      const text = readFileSync(join(root, dir, name), "utf8");
      const r = parseReview(text);
      files += 1;
      assert.ok(r, `${dir}/${name} has a heading`);
      assert.equal(r.number, Number(dir), `${dir}/${name} number`);
      assert.ok(r.reviewedSha, `${dir}/${name} sha`);
      const beforeSections = text.split(/^### /m)[0];
      const rows = beforeSections.split("\n").filter((l) => /^\|\s*\**\s*(🔴|🟡|🟢)/.test(l)).length;
      assert.equal(r.findings.length, rows, `${dir}/${name} row count`);
      for (const f of r.findings) {
        assert.ok(f.comment.length > 0, `${dir}/${name} comment`);
        assert.ok(f.bodyOnly || (f.path && f.line > 0), `${dir}/${name} anchor: ${f.path} ${f.lineText}`);
      }
    }
  }
  assert.ok(files > 0);
});

test("patch parsing tracks right-side lines per hunk", () => {
  const hunks = parsePatch(PATCH);
  assert.deepEqual([...hunks[0]], [10, 11, 12, 13]);
  assert.deepEqual([...hunks[1]], [20, 21, 22]);
});

test("anchoring: inline, range, outside the diff, file not in PR", () => {
  const base = { bodyOnly: false, startLine: null };
  assert.equal(anchorFinding(fileIndex, { ...base, path: "src/a.ts", line: 12 }).where, "inline");
  assert.deepEqual(anchorFinding(fileIndex, { ...base, path: "src/a.ts", line: 22, startLine: 20 }), { where: "inline", line: 22, startLine: 20 });
  assert.equal(anchorFinding(fileIndex, { ...base, path: "src/a.ts", line: 21, startLine: 12 }).startLine, null);
  assert.equal(anchorFinding(fileIndex, { ...base, path: "src/a.ts", line: 99 }).where, "body");
  assert.equal(anchorFinding(fileIndex, { ...base, path: "src/nope.ts", line: 12 }).where, "body");
});

test("grouping: first review, re-request, waiting on author", () => {
  const me = "me";
  const pr = { headSha: "bbb", requestedReviewers: ["me"], assignees: [], myReviews: [] };
  assert.equal(classifyPr(pr, me).group, "first");
  const reviewed = { ...pr, myReviews: [{ state: "CHANGES_REQUESTED", commitSha: "aaa" }] };
  const re = classifyPr(reviewed, me);
  assert.equal(re.group, "rerequest");
  assert.equal(re.newCommitsSinceMyReview, true);
  assert.equal(classifyPr({ ...reviewed, requestedReviewers: [] }, me).group, "waiting");
  assert.equal(classifyPr({ ...pr, requestedReviewers: [], assignees: ["me"] }, me).group, "first");
  assert.equal(classifyPr({ ...pr, myReviews: [{ state: "PENDING" }] }, me).group, "first");
});

const build = (overrides = {}) => {
  const { findings } = parseReview(SAMPLE);
  return buildReview({ findings, selectedIds: [], event: "COMMENT", headSha: "abc", fileIndex, ...overrides });
};
const ids = () => parseReview(SAMPLE).findings.map((f) => f.id);

test("only selected findings reach the payload", () => {
  const [high, medium] = ids();
  const { payload } = build({ selectedIds: [high] });
  assert.equal(payload.comments.length, 1);
  assert.equal(payload.comments[0].path, "src/a.ts");
  assert.equal(payload.comments[0].body, "🔴 **High** — Could we use `overupload` instead?");
  assert.equal(payload.body, "");
  assert.equal(payload.commit_id, "abc");
  assert.ok(!JSON.stringify(payload).includes("x || y"), "unselected finding leaked");
  void medium;
});

test("an edit for an unselected finding is ignored", () => {
  const [high, medium] = ids();
  const { payload } = build({ selectedIds: [high], edits: { [medium]: "SHOULD NOT APPEAR" } });
  assert.ok(!JSON.stringify(payload).includes("SHOULD NOT APPEAR"));
});

test("edited text replaces the comment, ranges become multi-line comments", () => {
  const [, medium] = ids();
  const { payload } = build({ selectedIds: [medium], edits: { [medium]: "Edited." } });
  assert.deepEqual(payload.comments[0], {
    path: "src/b.tsx",
    start_line: 20,
    start_side: "RIGHT",
    line: 22,
    side: "RIGHT",
    body: "🟡 **Medium** — Edited.",
  });
});

test("body findings and lines outside the diff go to the review body", () => {
  const [, , bodyRow, outside] = ids();
  const { payload, items } = build({ selectedIds: [bodyRow, outside], note: "Thanks!" });
  assert.equal(payload.comments.length, 0);
  assert.match(payload.body, /^Thanks!/);
  assert.match(payload.body, /Please update the body\./);
  assert.match(payload.body, /`src\/c\.ts:66`\n\nNit\./);
  assert.equal(items.find((i) => i.id === outside).where, "body");
});

test("selection errors: unknown id, empty comment, nothing to post, bad event", () => {
  const [high] = ids();
  const code = (fn) => {
    try {
      fn();
    } catch (e) {
      assert.ok(e instanceof PostError);
      return e.code;
    }
    return "no error";
  };
  assert.equal(code(() => build({ selectedIds: ["nope"] })), "unknown_finding");
  assert.equal(code(() => build({ selectedIds: [high], edits: { [high]: "  " } })), "empty_comment");
  assert.equal(code(() => build({ selectedIds: [] })), "nothing_to_post");
  assert.equal(code(() => build({ selectedIds: [], event: "REQUEST_CHANGES" })), "nothing_to_post");
  assert.equal(code(() => build({ selectedIds: [high], event: "MERGE" })), "bad_event");
  assert.equal(build({ selectedIds: [], event: "APPROVE" }).payload.comments.length, 0);
});

test("the hash changes whenever the payload changes", () => {
  const [high, medium] = ids();
  const a = build({ selectedIds: [high] }).hash;
  assert.equal(a, build({ selectedIds: [high] }).hash);
  assert.notEqual(a, build({ selectedIds: [high, medium] }).hash);
  assert.notEqual(a, build({ selectedIds: [high], event: "REQUEST_CHANGES" }).hash);
  assert.notEqual(a, build({ selectedIds: [high], edits: { [high]: "x" } }).hash);
});

test("the ledger blocks a finding that was already posted", () => {
  const [high, medium] = ids();
  const { items } = build({ selectedIds: [high, medium] });
  const conflicts = ledgerConflicts(items, [{ findingId: high, url: "u" }]);
  assert.deepEqual(conflicts.map((c) => c.id), [high]);
  assert.deepEqual(ledgerConflicts(items, []), []);
});

test("comments already on GitHub under my name are detected", () => {
  const [high, , bodyRow] = ids();
  const { items } = build({ selectedIds: [high, bodyRow], edits: { [high]: "Reworded by me." } });
  const sameSpot = { path: "src/a.ts", line: 12, body: "🔴 **High** — Could we use  `overupload` instead?", url: "c1" };
  assert.deepEqual(remoteDuplicates(items, { myComments: [sameSpot] }).map((d) => d.id), [high]);
  assert.deepEqual(remoteDuplicates(items, { myComments: [{ ...sameSpot, line: 13 }] }), []);
  assert.deepEqual(remoteDuplicates(items, { myComments: [{ ...sameSpot, body: "Something else" }] }), []);
  const review = { body: "🟢 **Low** — Please update the body.", url: "r1" };
  assert.deepEqual(remoteDuplicates(items, { myReviewBodies: [review] }).map((d) => d.id), [bodyRow]);
});
