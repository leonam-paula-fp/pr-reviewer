import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { parseReview } from "./parse-review.mjs";

/** A saved review the app reads: `<n>/<head sha>.md`. Other names in the folder (self-reviews, side notes) are ignored. */
export const REVIEW_FILE = /^[0-9a-f]{7,40}\.md$/;

export const expandHome =(path) => (path.startsWith("~") ? join(homedir(), path.slice(1)) : path);

export const createStore = ({ reviewsDir, dataDir }) => {
  const reviewsRoot = expandHome(reviewsDir);
  const postedDir = join(dataDir, "posted");
  mkdirSync(postedDir, { recursive: true });

  const ledgerFile = (number) => join(postedDir, `${Number(number)}.json`);

  return {
    /** Saved reviews of one PR, newest first. Self-reviews are left out. */
    reviews(number) {
      const dir = join(reviewsRoot, String(Number(number)));
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => REVIEW_FILE.test(name))
        .map((name) => {
          const file = join(dir, name);
          const review = parseReview(readFileSync(file, "utf8"));
          return { sha: name.replace(/\.md$/, ""), file, mtime: statSync(file).mtimeMs, review };
        })
        .filter((entry) => entry.review && entry.review.kind === "review")
        .sort((a, b) => b.mtime - a.mtime);
    },

    ledger(number) {
      const file = ledgerFile(number);
      if (!existsSync(file)) return [];
      return JSON.parse(readFileSync(file, "utf8"));
    },

    appendLedger(number, entries) {
      const file = ledgerFile(number);
      const next = [...this.ledger(number), ...entries];
      writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2));
      renameSync(`${file}.tmp`, file);
      return next;
    },
  };
};
