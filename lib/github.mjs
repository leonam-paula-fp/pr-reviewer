import { spawn } from "node:child_process";

const run = (command, args, { input, env } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve(stdout);
      const error = new Error((stderr || stdout || `gh exited with ${code ?? signal}`).trim());
      error.exitCode = code;
      error.timedOut = signal === "SIGKILL";
      error.stdout = stdout;
      reject(error);
    });
    child.stdin.end(input ?? "");
  });

const PR_FIELDS = `
  number title url state isDraft baseRefName headRefName headRefOid additions deletions changedFiles updatedAt createdAt
  author { login }
  reviewRequests(first: 30) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } ... on Bot { login } } } }
  assignees(first: 10) { nodes { login } }
  latestReviews(first: 30) { nodes { author { login } state submittedAt } }
  myReviews: reviews(author: $me, last: 30) { nodes { state submittedAt url body commit { oid } } }
`;

const INBOX_QUERY = `
query($requested: String!, $assigned: String!, $reviewed: String!, $me: String!) {
  requested: search(query: $requested, type: ISSUE, first: 100) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
  assigned: search(query: $assigned, type: ISSUE, first: 100) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
  reviewed: search(query: $reviewed, type: ISSUE, first: 100) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
}`;

const DETAIL_QUERY = `
query($owner: String!, $name: String!, $n: Int!, $me: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $n) {
      ${PR_FIELDS}
      reviews(last: 100) { nodes { author { login __typename } state submittedAt url } }
      comments(last: 100) { nodes { author { login __typename } url } }
      reviewThreads(first: 100) {
        nodes {
          isResolved isOutdated path line originalLine
          comments(first: 50) { nodes { author { login __typename } body url createdAt } }
        }
      }
    }
  }
}`;

const shapePr = (node) => ({
  number: node.number,
  title: node.title,
  url: node.url,
  state: node.state,
  isDraft: node.isDraft,
  baseRef: node.baseRefName,
  headRef: node.headRefName,
  headSha: node.headRefOid,
  additions: node.additions,
  deletions: node.deletions,
  changedFiles: node.changedFiles,
  updatedAt: node.updatedAt,
  createdAt: node.createdAt ?? null,
  author: node.author?.login ?? "ghost",
  requestedReviewers: node.reviewRequests.nodes
    .map((r) => r.requestedReviewer?.login ?? r.requestedReviewer?.name)
    .filter(Boolean),
  assignees: node.assignees.nodes.map((a) => a.login),
  latestReviews: node.latestReviews.nodes.map((r) => ({
    login: r.author?.login ?? "ghost",
    state: r.state,
    submittedAt: r.submittedAt,
  })),
  myReviews: node.myReviews.nodes.map((r) => ({
    state: r.state,
    submittedAt: r.submittedAt,
    url: r.url,
    body: r.body,
    commitSha: r.commit?.oid ?? null,
  })),
});

export const createGithub = ({ repo, ghUser, exec = run }) => {
  const [owner, name] = repo.split("/");
  let token = null;

  const env = async () => {
    if (!token) {
      const base = { ...process.env };
      delete base.GH_TOKEN;
      delete base.GITHUB_TOKEN;
      token = (await exec("gh", ["auth", "token", "--user", ghUser], { env: base })).trim();
    }
    const result = { ...process.env, GH_TOKEN: token };
    delete result.GITHUB_TOKEN;
    return result;
  };

  const api = async (args, input) => JSON.parse(await exec("gh", ["api", ...args], { input, env: await env() }));

  const graphql = async (query, variables) => {
    const result = await api(["graphql", "--input", "-"], JSON.stringify({ query, variables }));
    if (result.errors?.length) throw new Error(result.errors.map((e) => e.message).join("; "));
    return result.data;
  };

  return {
    me: ghUser,

    async inbox() {
      const scope = `repo:${repo} is:pr is:open`;
      const data = await graphql(INBOX_QUERY, {
        me: ghUser,
        requested: `${scope} review-requested:${ghUser}`,
        assigned: `${scope} assignee:${ghUser} -author:${ghUser}`,
        reviewed: `${scope} reviewed-by:${ghUser} -author:${ghUser}`,
      });
      const byNumber = new Map();
      for (const key of ["requested", "assigned", "reviewed"]) {
        for (const node of data[key].nodes) {
          if (node?.number && !byNumber.has(node.number)) byNumber.set(node.number, shapePr(node));
        }
      }
      return [...byNumber.values()];
    },

    async detail(number) {
      const data = await graphql(DETAIL_QUERY, { owner, name, n: number, me: ghUser });
      const node = data.repository.pullRequest;
      if (!node) throw new Error(`PR #${number} not found`);
      return {
        pr: shapePr(node),
        reviews: node.reviews.nodes.map((r) => ({
          login: r.author?.login ?? "ghost",
          isBot: r.author?.__typename === "Bot",
          state: r.state,
          submittedAt: r.submittedAt,
          url: r.url,
        })),
        issueComments: node.comments.nodes.map((c) => ({
          login: c.author?.login ?? "ghost",
          isBot: c.author?.__typename === "Bot",
          url: c.url,
        })),
        threads: node.reviewThreads.nodes.map((t) => ({
          resolved: t.isResolved,
          outdated: t.isOutdated,
          path: t.path,
          line: t.line,
          originalLine: t.originalLine,
          comments: t.comments.nodes.map((c) => ({
            login: c.author?.login ?? "ghost",
            isBot: c.author?.__typename === "Bot",
            body: c.body,
            url: c.url,
            createdAt: c.createdAt,
          })),
        })),
      };
    },

    async files(number) {
      const pages = await api([`repos/${repo}/pulls/${number}/files?per_page=100`, "--paginate", "--slurp"]);
      return pages.flat().map((f) => ({ filename: f.filename, patch: f.patch ?? null }));
    },

    async commitsBetween(base, head) {
      try {
        const result = await api([`repos/${repo}/compare/${base}...${head}`, "--jq", "{ahead_by}"]);
        return result.ahead_by;
      } catch {
        return null;
      }
    },

    async postReview(number, payload) {
      const result = await api(
        ["-X", "POST", `repos/${repo}/pulls/${number}/reviews`, "--input", "-"],
        JSON.stringify(payload),
      );
      return { id: result.id, url: result.html_url, state: result.state };
    },
  };
};
