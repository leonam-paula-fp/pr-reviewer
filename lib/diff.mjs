export const parsePatch = (patch) => {
  const hunks = [];
  if (!patch) return hunks;
  let hunk = null;
  let right = 0;
  for (const line of patch.split("\n")) {
    const head = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (head) {
      hunk = new Set();
      hunks.push(hunk);
      right = Number(head[1]);
    } else if (hunk) {
      if (line.startsWith("+") || line.startsWith(" ")) {
        hunk.add(right);
        right += 1;
      } else if (line.startsWith("-") || line.startsWith("\\")) {
        // left side only, or "\ No newline at end of file"
      } else if (line === "") {
        hunk.add(right);
        right += 1;
      }
    }
  }
  return hunks;
};

export const buildFileIndex = (files) => {
  const index = new Map();
  for (const file of files) index.set(file.filename, parsePatch(file.patch));
  return index;
};

export const anchorFinding = (fileIndex, finding) => {
  if (finding.bodyOnly || !finding.path || finding.line == null) {
    return { where: "body", reason: "marked for the review body" };
  }
  const hunks = fileIndex.get(finding.path);
  if (!hunks) return { where: "body", reason: "file is not in this PR's diff" };
  const hunk = hunks.find((h) => h.has(finding.line));
  if (!hunk) return { where: "body", reason: "line is not in the current diff" };
  if (finding.startLine != null && hunk.has(finding.startLine)) {
    return { where: "inline", line: finding.line, startLine: finding.startLine };
  }
  return { where: "inline", line: finding.line, startLine: null };
};
