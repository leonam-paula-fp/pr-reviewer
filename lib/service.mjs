import { classifyPr } from "./classify.mjs";
import { anchorFinding, buildFileIndex } from "./diff.mjs";
import { countBySeverity } from "./parse-review.mjs";
import { buildReview, ledgerConflicts, PostError, remoteDuplicates } from "./post.mjs";

const RANK = { APPROVED: 3, CHANGES_REQUESTED: 3, DISMISSED: 2, COMMENTED: 1 };
const SUBMITTED = new Set(Object.keys(RANK));

const isStale = (reviewedSha, headSha) => !reviewedSha || !headSha.startsWith(reviewedSha);

const localSummary = (store, pr) => {
  const saved = store.reviews(pr.number);
  if (!saved.length) return { hasReview: false };
  const [latest] = saved;
  const posted = new Set(store.ledger(pr.number).map((e) => e.findingId));
  return {
    hasReview: true,
    reviewedSha: latest.sha,
    stale: isStale(latest.sha, pr.headSha),
    mode: latest.review.mode,
    verdict: latest.review.verdict,
    counts: countBySeverity(latest.review.findings),
    findings: latest.review.findings.length,
    postedFindings: latest.review.findings.filter((f) => posted.has(f.id)).length,
  };
};

const reviewerSummary = (detail, me) => {
  const people = new Map();
  const person = (login, isBot) => {
    if (!people.has(login)) {
      people.set(login, { login, isBot: Boolean(isBot), isMe: login === me, state: null, submittedAt: null, comments: 0, requested: false });
    }
    return people.get(login);
  };
  for (const review of detail.reviews) {
    if (!SUBMITTED.has(review.state)) continue;
    const p = person(review.login, review.isBot);
    const decisive = RANK[review.state] > 1;
    if (decisive || p.state === null || p.state === "COMMENTED") {
      p.state = review.state;
      p.submittedAt = review.submittedAt;
    }
  }
  for (const thread of detail.threads) for (const c of thread.comments) person(c.login, c.isBot).comments += 1;
  for (const c of detail.issueComments) person(c.login, c.isBot).comments += 1;
  for (const login of detail.pr.requestedReviewers) person(login, false).requested = true;
  people.delete(detail.pr.author);
  return [...people.values()].sort((a, b) => Number(b.isMe) - Number(a.isMe) || a.login.localeCompare(b.login));
};

const myThreadSummary = (detail, me) => {
  const mine = detail.threads.filter((t) => t.comments[0]?.login === me);
  return {
    total: mine.length,
    resolved: mine.filter((t) => t.resolved).length,
    open: mine.filter((t) => !t.resolved).length,
    items: mine.map((t) => ({
      path: t.path,
      line: t.line ?? t.originalLine,
      resolved: t.resolved,
      outdated: t.outdated,
      url: t.comments[0].url,
      excerpt: t.comments[0].body.replace(/\s+/g, " ").slice(0, 160),
      replies: t.comments.length - 1,
    })),
  };
};

export const createService = ({ github, store, runner, now = () => Date.now() }) => {
  const me = github.me;
  const posting = new Set();
  const fileIndexCache = new Map();
  let inboxCache = null;

  const fileIndexFor = async (number, headSha) => {
    const key = `${number}@${headSha}`;
    if (!fileIndexCache.has(key)) fileIndexCache.set(key, buildFileIndex(await github.files(number)));
    return fileIndexCache.get(key);
  };

  const myRemote = (detail) => ({
    myComments: detail.threads.flatMap((t) =>
      t.comments
        .filter((c) => c.login === me)
        .map((c) => ({ path: t.path, line: t.line, originalLine: t.originalLine, body: c.body, url: c.url })),
    ),
    myReviewBodies: detail.pr.myReviews.filter((r) => r.body).map((r) => ({ body: r.body, url: r.url })),
  });

  const prepare = async (number, request) => {
    const saved =
      request.reviewSha == null
        ? { sha: null, review: { findings: [] } }
        : store.reviews(number).find((entry) => entry.sha === request.reviewSha);
    if (!saved) throw new PostError("no_review", "That saved review no longer exists. Reload the PR.");
    const detail = await github.detail(number);
    const { pr } = detail;
    const fileIndex = await fileIndexFor(number, pr.headSha);
    const built = buildReview({
      findings: saved.review.findings,
      selectedIds: request.selectedIds,
      edits: request.edits ?? {},
      event: request.event,
      note: request.note ?? "",
      headSha: pr.headSha,
      fileIndex,
    });

    const blockers = [];
    if (pr.state !== "OPEN") blockers.push({ code: "not_open", message: `This PR is ${pr.state.toLowerCase()}.` });
    if (request.event !== "COMMENT" && pr.author === me) {
      blockers.push({ code: "own_pr", message: "You cannot approve or request changes on your own PR." });
    }
    for (const conflict of ledgerConflicts(built.items, store.ledger(number))) {
      blockers.push({
        code: "already_posted",
        findingId: conflict.id,
        url: conflict.entry.url,
        message: "Already posted from this app.",
      });
    }
    for (const dupe of remoteDuplicates(built.items, myRemote(detail))) {
      blockers.push({
        code: "already_on_github",
        findingId: dupe.id,
        url: dupe.url,
        message: "The same comment is already on this PR under your name.",
      });
    }

    const warnings = [];
    const atHead = detail.pr.myReviews.filter((r) => SUBMITTED.has(r.state) && r.commitSha === pr.headSha);
    const needsSecondReviewAck = atHead.length > 0;
    if (needsSecondReviewAck) {
      const last = atHead[atHead.length - 1];
      warnings.push({
        code: "review_at_head",
        url: last.url,
        message: `You already posted a review (${last.state.toLowerCase().replace("_", " ")}) at this commit.`,
      });
    }
    if (saved.sha && isStale(saved.sha, pr.headSha)) {
      warnings.push({
        code: "stale",
        message: `The PR has new commits since this review was written (reviewed ${saved.sha}, head is ${pr.headSha.slice(0, 7)}). Lines may have moved.`,
      });
    }
    if (pr.isDraft) warnings.push({ code: "draft", message: "This PR is a draft." });
    for (const item of built.items.filter((i) => i.where === "body" && i.path && i.reason !== "marked for the review body")) {
      warnings.push({ code: "moved_to_body", findingId: item.id, message: `${item.path}:${item.line} goes into the review summary: ${item.reason}.` });
    }

    return { ...built, pr, blockers, warnings, needsSecondReviewAck, reviewSha: saved.sha };
  };

  return {
    async inbox({ refresh = false } = {}) {
      if (refresh || !inboxCache || now() - inboxCache.at > 60_000) {
        inboxCache = { at: now(), prs: await github.inbox() };
      }
      const jobs = runner?.statuses() ?? {};
      const prs = inboxCache.prs
        .map((pr) => {
          const cls = classifyPr(pr, me);
          return {
            number: pr.number,
            title: pr.title,
            url: pr.url,
            author: pr.author,
            isDraft: pr.isDraft,
            baseRef: pr.baseRef,
            headSha: pr.headSha,
            updatedAt: pr.updatedAt,
            createdAt: pr.createdAt ?? null,
            assignees: pr.assignees ?? [],
            group: cls.group,
            requested: cls.requested,
            assigned: cls.assigned,
            myLastReview: cls.lastReview && { state: cls.lastReview.state, submittedAt: cls.lastReview.submittedAt },
            newCommitsSinceMyReview: cls.newCommitsSinceMyReview,
            others: pr.latestReviews.filter((r) => r.login !== me).map((r) => ({ login: r.login, state: r.state })),
            local: localSummary(store, pr),
            job: jobs[pr.number] ?? null,
          };
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { me, fetchedAt: inboxCache.at, prs };
    },

    async detail(number) {
      const detail = await github.detail(number);
      const { pr } = detail;
      const cls = classifyPr(pr, me);
      const [fileIndex, commitsSinceMyReview] = await Promise.all([
        fileIndexFor(number, pr.headSha),
        cls.newCommitsSinceMyReview ? github.commitsBetween(cls.lastReview.commitSha, pr.headSha) : 0,
      ]);
      const ledger = store.ledger(number);
      const posted = new Map(ledger.map((e) => [e.findingId, e]));
      const remote = myRemote(detail);
      const reviews = store.reviews(number).map((entry) => ({
        sha: entry.sha,
        savedAt: entry.mtime,
        stale: isStale(entry.sha, pr.headSha),
        ...entry.review,
        findings: entry.review.findings.map((finding) => {
          const anchor = anchorFinding(fileIndex, finding);
          const probe = [{ id: finding.id, text: finding.comment, original: finding.comment, path: finding.path, line: anchor.line ?? finding.line, where: anchor.where }];
          const [onGithub] = posted.has(finding.id) ? [] : remoteDuplicates(probe, remote);
          return { ...finding, anchor, posted: posted.get(finding.id) ?? null, onGithub: onGithub ?? null };
        }),
      }));
      return {
        me,
        pr: {
          ...pr,
          myReviews: undefined,
          group: cls.group,
          requested: cls.requested,
          assigned: cls.assigned,
          myLastReview: cls.lastReview && {
            state: cls.lastReview.state,
            submittedAt: cls.lastReview.submittedAt,
            url: cls.lastReview.url,
            commitSha: cls.lastReview.commitSha,
          },
          newCommitsSinceMyReview: cls.newCommitsSinceMyReview,
          commitsSinceMyReview,
        },
        reviewers: reviewerSummary(detail, me),
        myThreads: myThreadSummary(detail, me),
        reviews,
        job: runner?.get(number) ?? null,
        reviewPrompt: runner?.prompt(number) ?? null,
      };
    },

    async preview(number, request) {
      const prepared = await prepare(number, request);
      return {
        hash: prepared.hash,
        payload: prepared.payload,
        items: prepared.items,
        blockers: prepared.blockers,
        warnings: prepared.warnings,
        needsSecondReviewAck: prepared.needsSecondReviewAck,
      };
    },

    async post(number, request) {
      if (posting.has(number)) throw new PostError("in_flight", "A review for this PR is being posted right now.");
      posting.add(number);
      try {
        const prepared = await prepare(number, request);
        if (prepared.blockers.length) {
          throw new PostError("blocked", prepared.blockers[0].message, prepared.blockers);
        }
        if (prepared.hash !== request.hash) {
          throw new PostError("changed", "The PR or the selection changed after the confirmation was shown. Nothing was posted. Review it again.");
        }
        if (prepared.needsSecondReviewAck && request.allowSecondReview !== true) {
          throw new PostError("second_review", "You already posted a review at this commit. Tick the box in the confirmation to post another.");
        }
        let result;
        try {
          result = await github.postReview(number, prepared.payload);
        } catch (error) {
          const outcome = error.timedOut
            ? "GitHub did not answer in time, so it is unknown whether the review was posted. Check the PR before trying again."
            : `GitHub refused the review, so nothing was posted: ${error.message}`;
          throw new PostError(error.timedOut ? "unknown_outcome" : "github_error", outcome);
        }
        const postedAt = new Date(now()).toISOString();
        store.appendLedger(
          number,
          prepared.items.map((item) => ({
            findingId: item.id,
            reviewId: result.id,
            url: result.url,
            postedAt,
            event: request.event,
            where: item.where,
            path: item.path,
            line: item.line,
            reviewSha: prepared.reviewSha,
            headSha: prepared.pr.headSha,
          })),
        );
        inboxCache = null;
        return { ...result, posted: prepared.items.length, event: request.event };
      } finally {
        posting.delete(number);
      }
    },
  };
};
