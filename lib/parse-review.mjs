import { createHash } from "node:crypto";

const HEADING = /^#{1,4}\s+(PR Review|Self-review):?\s*(.*)$/;
const ROW = /^\|\s*\**\s*(🔴|🟡|🟢)\s*\**\s*(Critical|High|Medium|Low)\b/;
const SECTION = /^###\s+(.+?)\s*$/;

const splitCells = (row, respectBackticks) => {
  const cells = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < row.length; i += 1) {
    const ch = row[i];
    if (ch === "\\" && row[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (ch === "`" && respectBackticks) {
      inCode = !inCode;
      current += ch;
    } else if (ch === "|" && !inCode) {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells.map((c) => c.trim());
};

const rowCells = (line) => {
  const inner = line.trim().replace(/^\|/, "").replace(/\|\s*$/, "");
  const aware = splitCells(inner, true);
  if (aware.length === 4) return aware;
  const naive = splitCells(inner, false);
  if (naive.length < 4) return null;
  return [
    naive[0],
    naive.slice(1, naive.length - 2).join(" | "),
    naive[naive.length - 2],
    naive[naive.length - 1],
  ];
};

const parseLineCell = (cell) => {
  const text = cell.replace(/`/g, "").trim();
  let m = text.match(/^(\d+)$/);
  if (m) return { line: Number(m[1]), startLine: null, bodyOnly: false };
  m = text.match(/^(\d+)\s*[–—-]\s*(\d+)$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return { line: Math.max(a, b), startLine: a === b ? null : Math.min(a, b), bodyOnly: false };
  }
  m = text.match(/^body\s*\(L(\d+)\)/i);
  if (m) return { line: Number(m[1]), startLine: null, bodyOnly: true };
  return { line: null, startLine: null, bodyOnly: true };
};

const parseRow = (line) => {
  const head = line.match(ROW);
  const cells = rowCells(line);
  if (!head || !cells) return null;
  const [sevCell, comment, fileCell, lineCell] = cells;
  const why = sevCell
    .replace(/\*/g, "")
    .replace(/^(🔴|🟡|🟢)\s*(Critical|High|Medium|Low)\s*[—–-]?\s*/, "")
    .trim();
  const path = fileCell.replace(/`/g, "").trim();
  const hasPath = path !== "" && !/^[—–-]$/.test(path);
  const id = createHash("sha1")
    .update([path, lineCell, comment].join("\u0000"))
    .digest("hex")
    .slice(0, 12);
  return {
    id,
    emoji: head[1],
    severity: head[2].toLowerCase(),
    severityLabel: head[2],
    why,
    comment,
    path: hasPath ? path : null,
    lineText: lineCell,
    ...parseLineCell(lineCell),
  };
};

const cleanTitle = (raw) => {
  let title = raw.replace(/\s*\(#\d+\)\s*$/, "").replace(/\*\*/g, "");
  const link = title.match(/^\[(.*)\]\((https?:[^)]+)\)$/);
  let url = null;
  if (link) {
    title = link[1];
    url = link[2];
  }
  return { title: title.trim(), url };
};

export const parseReview = (markdown) => {
  const review = {
    kind: null,
    number: null,
    title: "",
    url: null,
    headRef: null,
    baseRef: null,
    author: null,
    files: null,
    additions: null,
    deletions: null,
    reviewedSha: null,
    mode: null,
    deltaSince: null,
    verdict: null,
    verdictReason: "",
    findings: [],
    sections: [],
    summary: "",
  };
  let section = null;

  for (const line of markdown.split("\n")) {
    const heading = line.match(HEADING);
    if (heading && review.kind === null) {
      review.kind = heading[1] === "Self-review" ? "self" : "review";
      const numbers = [...heading[2].matchAll(/#(\d+)/g)];
      if (numbers.length) review.number = Number(numbers[numbers.length - 1][1]);
      Object.assign(review, cleanTitle(heading[2]));
      continue;
    }
    if (review.kind === null) continue;

    const sectionHead = line.match(SECTION);
    if (sectionHead) {
      section = { name: sectionHead[1], lines: [] };
      review.sections.push(section);
      continue;
    }
    if (section) {
      if (/^Saved:\s/.test(line)) {
        section = null;
        continue;
      }
      section.lines.push(line);
      continue;
    }

    if (line.startsWith("Branch:")) {
      const refs = line.match(/^Branch:\s*`([^`]+)`\s*→\s*`([^`]+)`/);
      if (refs) [, review.headRef, review.baseRef] = refs;
      review.author = line.match(/author @([\w-]+)/)?.[1] ?? null;
      const size = line.match(/(\d+) files?, \+(\d+)\/[−-](\d+)/);
      if (size) {
        review.files = Number(size[1]);
        review.additions = Number(size[2]);
        review.deletions = Number(size[3]);
      }
      review.reviewedSha = line.match(/reviewed at `([0-9a-f]+)`/)?.[1] ?? null;
      const mode = line.match(/mode:\s*(\w+)(?:\s+since\s+`([0-9a-f]+)`)?/);
      if (mode) {
        review.mode = mode[1];
        review.deltaSince = mode[2] ?? null;
      }
    } else if (line.startsWith("Verdict:")) {
      const verdict = line.match(/^Verdict:\s*\*\*(APPROVE|COMMENT|REQUEST CHANGES)\*\*\s*[—–-]?\s*(.*)$/);
      if (verdict) {
        review.verdict = verdict[1].replace(" ", "_");
        review.verdictReason = verdict[2].trim();
      }
    } else if (ROW.test(line)) {
      const finding = parseRow(line);
      if (finding) review.findings.push(finding);
    }
  }

  review.sections = review.sections
    .map((s) => ({ name: s.name, text: s.lines.join("\n").trim() }))
    .filter((s) => s.text !== "");
  const summaryIndex = review.sections.findIndex((s) => s.name === "Summary");
  if (summaryIndex >= 0) review.summary = review.sections.splice(summaryIndex, 1)[0].text;
  if (review.kind === null) return null;
  return review;
};

export const countBySeverity = (findings) => {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return counts;
};
