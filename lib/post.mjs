import { createHash } from "node:crypto";

import { anchorFinding } from "./diff.mjs";

export const EVENTS = ["APPROVE", "COMMENT", "REQUEST_CHANGES"];

export class PostError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const normalizeText = (text) =>
  String(text ?? "")
    .replace(/^\s*(🔴|🟡|🟢)\s*\*\*\w+\*\*\s*[—–-]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();

const tag = (finding) => `${finding.emoji} **${finding.severityLabel}** —`;

export const payloadHash = (payload) =>
  createHash("sha256").update(JSON.stringify(payload)).digest("hex");

/**
 * Builds the one request sent to GitHub. Only findings named in `selectedIds` can
 * end up in it. Throws PostError on anything that does not add up.
 */
export const buildReview = ({ findings, selectedIds, edits = {}, event, note = "", headSha, fileIndex }) => {
  if (!EVENTS.includes(event)) throw new PostError("bad_event", "Choose Approve, Comment or Request changes.");
  if (!headSha) throw new PostError("no_head", "The PR head commit is unknown.");

  const ids = [...new Set(selectedIds ?? [])];
  const byId = new Map(findings.map((f) => [f.id, f]));
  const unknown = ids.filter((id) => !byId.has(id));
  if (unknown.length) {
    throw new PostError("unknown_finding", "The selection names findings that are not in this review. Reload and try again.", unknown);
  }

  const items = findings
    .filter((f) => ids.includes(f.id))
    .map((finding) => {
      const text = (edits[finding.id] ?? finding.comment).trim();
      if (!text) throw new PostError("empty_comment", `The comment on ${finding.path ?? "the review body"} is empty.`, [finding.id]);
      return { finding, text, anchor: anchorFinding(fileIndex, finding) };
    });

  const comments = items
    .filter((i) => i.anchor.where === "inline")
    .map(({ finding, text, anchor }) => ({
      path: finding.path,
      ...(anchor.startLine != null ? { start_line: anchor.startLine, start_side: "RIGHT" } : {}),
      line: anchor.line,
      side: "RIGHT",
      body: `${tag(finding)} ${text}`,
    }));

  const bodyParts = [];
  if (note.trim()) bodyParts.push(note.trim());
  for (const { finding, text } of items.filter((i) => i.anchor.where === "body")) {
    const place = finding.path ? `\`${finding.path}${finding.line != null && !finding.bodyOnly ? `:${finding.lineText.replace(/`/g, "").trim()}` : ""}\`` : null;
    bodyParts.push(place ? `${tag(finding)} ${place}\n\n${text}` : `${tag(finding)} ${text}`);
  }
  const body = bodyParts.join("\n\n");

  if (event !== "APPROVE" && !comments.length && !body) {
    throw new PostError("nothing_to_post", "Select at least one comment or write a note. Only Approve can be posted empty.");
  }

  const payload = { commit_id: headSha, event, body, comments };
  return {
    payload,
    hash: payloadHash(payload),
    items: items.map(({ finding, text, anchor }) => ({
      id: finding.id,
      severity: finding.severity,
      path: finding.path,
      line: finding.line,
      text,
      original: finding.comment,
      where: anchor.where,
      reason: anchor.reason ?? null,
      startLine: anchor.startLine ?? null,
    })),
  };
};

/** Findings that were already posted from this tool. */
export const ledgerConflicts = (items, ledger) => {
  const posted = new Map((ledger ?? []).map((entry) => [entry.findingId, entry]));
  return items.filter((i) => posted.has(i.id)).map((i) => ({ id: i.id, entry: posted.get(i.id) }));
};

/** Findings that already exist on GitHub under my name (posted by hand or from a chat session). */
export const remoteDuplicates = (items, { myComments = [], myReviewBodies = [] }) => {
  const dupes = [];
  for (const item of items) {
    const texts = [normalizeText(item.text), normalizeText(item.original)].filter(Boolean);
    if (item.where === "inline") {
      const hit = myComments.find(
        (c) =>
          c.path === item.path &&
          (c.line === item.line || c.originalLine === item.line) &&
          texts.includes(normalizeText(c.body)),
      );
      if (hit) dupes.push({ id: item.id, url: hit.url ?? null });
    } else {
      const hit = myReviewBodies.find((r) => texts.some((t) => normalizeText(r.body).includes(t)));
      if (hit) dupes.push({ id: item.id, url: hit.url ?? null });
    }
  }
  return dupes;
};
