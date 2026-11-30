// Demo mode: made-up pull requests, reviewers and findings, held in memory.
// Nothing here talks to GitHub or to Claude.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ME = "sam-rivera";
const REPO = "acme/storefront";
const HOUR = 3_600_000;

const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();
const sha = (seed) => seed.repeat(Math.ceil(40 / seed.length)).slice(0, 40);
const prUrl = (number) => `https://github.com/${REPO}/pull/${number}`;
const added = (start, count) => `@@ -${start},0 +${start},${count} @@\n${Array.from({ length: count }, (_, i) => `+line ${start + i}`).join("\n")}`;

const pr = (number, title, author, head, rest = {}) => ({
  number,
  title,
  url: prUrl(number),
  state: "OPEN",
  isDraft: false,
  baseRef: "master",
  headRef: `feature/${number}`,
  headSha: sha(head),
  additions: 120,
  deletions: 18,
  changedFiles: 4,
  updatedAt: ago(3),
  createdAt: ago(60),
  author,
  requestedReviewers: [],
  assignees: [],
  latestReviews: [],
  myReviews: [],
  ...rest,
});

const mine = (state, hours, number, commit) => ({ state, submittedAt: ago(hours), url: `${prUrl(number)}#pullrequestreview-1`, body: "", commitSha: sha(commit) });

const REVIEWS = {
  412: `## PR Review: **[Fix cart total rounding when a discount and tax both apply](${prUrl(412)})** (#412)
Branch: \`fix/cart-rounding\` → \`master\` · author @priya-nair · 4 files, +186/−41 · reviewed at \`a41c9e2\` · mode: delta since \`77b0d15\`
Verdict: **REQUEST CHANGES** — the tax is still computed before the discount for bundled items.

| Severity | Comment (postable verbatim) | File | New-file line |
|---|---|---|---|
| 🔴 High — bundles still round twice | For bundled items the tax is taken from the pre-discount price, so a 3-item bundle with a 10% code is off by a cent. Could we apply the discount first here, like the single-item path does? | \`src/cart/totals.ts\` | 44 |
| 🟡 Medium — currency assumed to have 2 decimals | \`Math.round(value * 100) / 100\` is wrong for JPY and KWD. \`roundToMinorUnit(value, currency)\` already exists in \`money.ts\`. | \`src/cart/totals.ts\` | 47–49 |
| 🟡 Medium — test covers one code path | The new test only uses a percentage discount. A fixed-amount discount goes through \`applyFixed\`, which still rounds per line. | \`src/cart/totals.test.ts\` | 12 |
| 🟢 Low — description is out of date | The PR body still says the fix is in \`checkout.ts\`. | — | body (L4) |

### Prior findings
- [src/cart/totals.ts:31] negative totals when the discount exceeds the subtotal — **resolved**
- [src/cart/totals.ts:44] tax computed before discount — **still open**

### Summary
0 critical, 1 high, 2 medium, 1 low. The single-item path is fixed; bundles are not.
`,
  398: `## PR Review: **[Retry failed webhook deliveries with backoff](${prUrl(398)})** (#398)
Branch: \`feat/webhook-retry\` → \`master\` · author @diego-santos · 6 files, +240/−12 · reviewed at \`c7e2f10\` · mode: delta since \`19ad3b4\`
Verdict: **COMMENT** — the earlier findings are fixed; two smaller points remain.

| Severity | Comment (postable verbatim) | File | New-file line |
|---|---|---|---|
| 🟡 Medium — no upper bound on the delay | With \`2 ** attempt\` seconds the tenth retry waits 17 minutes and the fifteenth nine hours. A cap of a few minutes would keep the queue predictable. | \`src/webhooks/retry.ts\` | 22 |
| 🟢 Low — log line leaks the signing secret | The debug log prints the full headers, including \`X-Signature\`. | \`src/webhooks/deliver.ts\` | 58 |

### Summary
0 critical, 0 high, 1 medium, 1 low.
`,
  421: `## PR Review: **[Add saved addresses to checkout](${prUrl(421)})** (#421)
Branch: \`feat/saved-addresses\` → \`master\` · author @lena-fischer · 9 files, +412/−30 · reviewed at \`e93b7d4\` · mode: full
Verdict: **COMMENT** — works as described; three things worth a look before merge.

| Severity | Comment (postable verbatim) | File | New-file line |
|---|---|---|---|
| 🔴 High — another user's address can be loaded | \`GET /addresses/:id\` checks that the address exists but not that it belongs to the signed-in user. | \`src/api/addresses.ts\` | 31 |
| 🟡 Medium — default address is not unique | Two requests at once can leave two addresses with \`isDefault: true\`. | \`src/api/addresses.ts\` | 64–70 |
| 🟢 Low — empty state has no action | When the list is empty the screen shows a title only. A button to add the first address would help. | \`src/checkout/AddressList.tsx\` | 18 |

### Summary
0 critical, 1 high, 1 medium, 1 low.
`,
  425: `## PR Review: **[Show stock warnings on the product page](${prUrl(425)})** (#425)
Branch: \`feat/stock-warnings\` → \`master\` · author @tom-okafor · 5 files, +158/−9 · reviewed at \`5d0a8c3\` · mode: full
Verdict: **COMMENT** — small and focused; two points.

| Severity | Comment (postable verbatim) | File | New-file line |
|---|---|---|---|
| 🟡 Medium — warning flickers while loading | \`stock\` is \`undefined\` until the request returns, and \`undefined < 5\` is false, then true. Could we wait for the value before rendering the badge? | \`src/product/StockBadge.tsx\` | 14 |
| 🟢 Low — threshold is a magic number | \`5\` appears here and in \`inventory.ts\`. A shared constant would keep them in step. | \`src/product/StockBadge.tsx\` | 9 |

### Summary
0 critical, 0 high, 1 medium, 1 low.
`,
};

const FILES = {
  412: [
    { filename: "src/cart/totals.ts", patch: added(40, 14) },
    { filename: "src/cart/totals.test.ts", patch: added(8, 10) },
  ],
  398: [
    { filename: "src/webhooks/retry.ts", patch: added(15, 12) },
    { filename: "src/webhooks/deliver.ts", patch: added(52, 10) },
  ],
  421: [
    { filename: "src/api/addresses.ts", patch: `${added(28, 8)}\n${added(60, 14)}` },
    { filename: "src/checkout/AddressList.tsx", patch: added(10, 12) },
  ],
  425: [{ filename: "src/product/StockBadge.tsx", patch: added(6, 12) }],
};

const REVIEW_STEPS = [
  ["Bash: Read the pull request and its diff", "Reading PR #425: 5 files changed."],
  ["Read: src/product/StockBadge.tsx", "Reading PR #425: 5 files changed."],
  ["Grep: where the stock threshold is used", "Checking how the badge decides when to warn."],
  ["Read: src/product/inventory.ts", "Checking how the badge decides when to warn."],
  ["Bash: Check the existing review threads", "Nothing was raised by other reviewers yet."],
  ["Write: Save the review", "Two findings. Writing the report."],
];
const STEP_MS = 1500;

export const createDemo = () => {
  const root = mkdtempSync(join(tmpdir(), "pr-reviewer-demo-"));
  const reviewsDir = join(root, "reviews");
  const dataDir = join(root, "data");

  const saveReview = (number, head) => {
    mkdirSync(join(reviewsDir, String(number)), { recursive: true });
    writeFileSync(join(reviewsDir, String(number), `${head.slice(0, 7)}.md`), REVIEWS[number]);
  };

  const prs = [
    pr(412, "Fix cart total rounding when a discount and tax both apply", "priya-nair", "a41c9e2", {
      headRef: "fix/cart-rounding",
      additions: 186,
      deletions: 41,
      updatedAt: ago(2),
      requestedReviewers: [ME],
      assignees: ["priya-nair"],
      latestReviews: [
        { login: "tom-okafor", state: "APPROVED", submittedAt: ago(20) },
        { login: ME, state: "CHANGES_REQUESTED", submittedAt: ago(48) },
      ],
      myReviews: [mine("CHANGES_REQUESTED", 48, 412, "77b0d15")],
    }),
    pr(398, "Retry failed webhook deliveries with backoff", "diego-santos", "c7e2f10", {
      headRef: "feat/webhook-retry",
      additions: 240,
      deletions: 12,
      changedFiles: 6,
      updatedAt: ago(26),
      createdAt: ago(200),
      requestedReviewers: [ME],
      assignees: ["diego-santos"],
      latestReviews: [{ login: ME, state: "COMMENTED", submittedAt: ago(96) }],
      myReviews: [mine("COMMENTED", 96, 398, "19ad3b4")],
    }),
    pr(421, "Add saved addresses to checkout", "lena-fischer", "e93b7d4", {
      headRef: "feat/saved-addresses",
      additions: 412,
      deletions: 30,
      changedFiles: 9,
      updatedAt: ago(5),
      createdAt: ago(30),
      requestedReviewers: [ME, "tom-okafor"],
      assignees: ["lena-fischer"],
    }),
    pr(425, "Show stock warnings on the product page", "tom-okafor", "5d0a8c3", {
      headRef: "feat/stock-warnings",
      additions: 158,
      deletions: 9,
      changedFiles: 5,
      updatedAt: ago(1),
      createdAt: ago(9),
      requestedReviewers: [ME],
    }),
    pr(419, "Upgrade the payments SDK to v9", "priya-nair", "0b6f2aa", {
      isDraft: true,
      baseRef: "release/2.4",
      updatedAt: ago(50),
      createdAt: ago(120),
      requestedReviewers: [ME],
      latestReviews: [{ login: "diego-santos", state: "CHANGES_REQUESTED", submittedAt: ago(70) }],
    }),
    pr(427, "Speed up the order history query", "diego-santos", "9c1e5b7", {
      updatedAt: ago(8),
      createdAt: ago(12),
      assignees: [ME],
    }),
    pr(405, "Move email templates to the new renderer", "lena-fischer", "3fa8d61", {
      updatedAt: ago(72),
      createdAt: ago(300),
      latestReviews: [{ login: ME, state: "APPROVED", submittedAt: ago(72) }],
      myReviews: [mine("APPROVED", 72, 405, "3fa8d61")],
    }),
    pr(401, "Guard against empty search queries", "tom-okafor", "d27c4e9", {
      updatedAt: ago(30),
      createdAt: ago(240),
      latestReviews: [{ login: ME, state: "COMMENTED", submittedAt: ago(110) }],
      myReviews: [mine("COMMENTED", 110, 401, "8e1b0f3")],
    }),
    pr(390, "Cache product images on the device", "priya-nair", "61b9a0c", {
      updatedAt: ago(140),
      createdAt: ago(400),
      latestReviews: [
        { login: ME, state: "CHANGES_REQUESTED", submittedAt: ago(140) },
        { login: "lena-fischer", state: "APPROVED", submittedAt: ago(150) },
      ],
      myReviews: [mine("CHANGES_REQUESTED", 140, 390, "61b9a0c")],
    }),
  ];
  const byNumber = new Map(prs.map((p) => [p.number, p]));
  for (const number of [412, 398, 421]) saveReview(number, byNumber.get(number).headSha);

  const reviews = new Map(prs.map((p) => [p.number, [...p.latestReviews].map((r) => ({ ...r, isBot: false, url: `${p.url}#pullrequestreview-0` }))]));
  const threads = new Map(prs.map((p) => [p.number, []]));
  threads.set(412, [
    {
      resolved: true,
      outdated: true,
      path: "src/cart/totals.ts",
      line: 31,
      originalLine: 31,
      comments: [
        { login: ME, isBot: false, body: "🔴 **High** — The total goes negative when the discount is larger than the subtotal.", url: `${prUrl(412)}#discussion_r1`, createdAt: ago(48) },
        { login: "priya-nair", isBot: false, body: "Fixed, it is clamped at zero now.", url: `${prUrl(412)}#discussion_r2`, createdAt: ago(30) },
      ],
    },
    {
      resolved: false,
      outdated: false,
      path: "src/cart/totals.ts",
      line: 44,
      originalLine: 40,
      comments: [
        { login: ME, isBot: false, body: "🟡 **Medium** — Tax is computed before the discount.", url: `${prUrl(412)}#discussion_r3`, createdAt: ago(48) },
        { login: "priya-nair", isBot: false, body: "Done for single items, could you check again?", url: `${prUrl(412)}#discussion_r4`, createdAt: ago(3) },
      ],
    },
  ]);

  const STATES = { APPROVE: "APPROVED", COMMENT: "COMMENTED", REQUEST_CHANGES: "CHANGES_REQUESTED" };
  let reviewId = 5000;

  const github = {
    me: ME,
    inbox: async () => prs.map((p) => ({ ...p })),
    detail: async (number) => {
      const found = byNumber.get(number);
      if (!found) throw new Error(`PR #${number} not found`);
      return { pr: { ...found }, reviews: reviews.get(number), issueComments: [], threads: threads.get(number) };
    },
    files: async (number) => FILES[number] ?? [],
    commitsBetween: async () => 3,
    postReview: async (number, payload) => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      const found = byNumber.get(number);
      const id = (reviewId += 1);
      const url = `${found.url}#pullrequestreview-${id}`;
      const state = STATES[payload.event];
      const submittedAt = new Date().toISOString();
      found.myReviews = [...found.myReviews, { state, submittedAt, url, body: payload.body ?? "", commitSha: found.headSha }];
      found.latestReviews = [...found.latestReviews.filter((r) => r.login !== ME), { login: ME, state, submittedAt }];
      found.requestedReviewers = found.requestedReviewers.filter((login) => login !== ME);
      found.updatedAt = submittedAt;
      reviews.get(number).push({ login: ME, isBot: false, state, submittedAt, url });
      for (const comment of payload.comments ?? []) {
        threads.get(number).push({
          resolved: false,
          outdated: false,
          path: comment.path,
          line: comment.line,
          originalLine: comment.line,
          comments: [{ login: ME, isBot: false, body: comment.body, url: `${found.url}#discussion_r${id}`, createdAt: submittedAt }],
        });
      }
      return { id, url, state };
    },
  };

  const jobs = new Map();
  const view = (job) => {
    if (!job) return null;
    const done = Math.min(REVIEW_STEPS.length, Math.floor((Date.now() - job.startedAt) / STEP_MS));
    if (done >= REVIEW_STEPS.length && job.status === "running") {
      saveReview(job.number, byNumber.get(job.number).headSha);
      job.status = "done";
      job.endedAt = Date.now();
    }
    const [last, lastText] = REVIEW_STEPS[Math.max(0, done - 1)];
    return {
      number: job.number,
      status: job.status,
      startedAt: job.startedAt,
      endedAt: job.endedAt ?? null,
      error: null,
      prompt: job.prompt,
      logFile: join(dataDir, "jobs", `${job.number}.log`),
      progress: { steps: done, last: done ? last : null, lastText: done ? lastText : null, result: null, isError: false, raw: "" },
    };
  };

  const runner = {
    prompt: (number) => `Run the \`pr-review\` skill on PR #${number} in ${REPO}. You are unattended: do not ask questions. Do not post anything on GitHub.`,
    get: (number) => view(jobs.get(Number(number))),
    statuses: () => Object.fromEntries([...jobs.values()].map((job) => [job.number, view(job).status])),
    start: (rawNumber) => {
      const number = Number(rawNumber);
      if (!REVIEWS[number]) throw new Error("The demo can only review #425.");
      if (jobs.get(number)?.status !== "running") jobs.set(number, { number, status: "running", startedAt: Date.now(), prompt: runner.prompt(number) });
      return view(jobs.get(number));
    },
  };

  const openSession = async () => ({ opened: false });

  return { github, runner, openSession, reviewsDir, dataDir };
};
