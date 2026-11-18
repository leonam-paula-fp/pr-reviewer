export const GROUPS = [
  { id: "rerequest", label: "Re-requested after your review" },
  { id: "first", label: "First review" },
  { id: "waiting", label: "Reviewed, waiting on author" },
];

const SUBMITTED = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]);

export const classifyPr = (pr, me) => {
  const myReviews = (pr.myReviews ?? []).filter((r) => SUBMITTED.has(r.state));
  const requested = (pr.requestedReviewers ?? []).includes(me);
  const assigned = (pr.assignees ?? []).includes(me);
  const lastReview = myReviews.length ? myReviews[myReviews.length - 1] : null;
  let group = "waiting";
  if (requested && lastReview) group = "rerequest";
  else if (!lastReview && (requested || assigned)) group = "first";
  const newCommits = Boolean(lastReview?.commitSha && lastReview.commitSha !== pr.headSha);
  return { group, requested, assigned, lastReview, newCommitsSinceMyReview: newCommits };
};
