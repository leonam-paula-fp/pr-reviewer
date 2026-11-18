import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));

/** `config.json` holds the defaults; `config.local.json` (not in git) holds this machine's values. */
export const loadConfig = (root) => {
  const base = read(join(root, "config.json"));
  const localFile = join(root, "config.local.json");
  const local = existsSync(localFile) ? read(localFile) : {};
  return { ...base, ...local, claude: { ...base.claude, ...local.claude } };
};

export const configProblems = (config) => {
  const problems = [];
  if (!/^[^/\s]+\/[^/\s]+$/.test(config.repo ?? "") || config.repo === "owner/repo") problems.push('"repo" must be the GitHub repository to review, as "owner/name".');
  if (!config.ghUser) problems.push('"ghUser" must be the GitHub account that `gh` is signed in as.');
  return problems;
};
