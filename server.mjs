import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { configProblems, loadConfig } from "./lib/config.mjs";
import { createGithub } from "./lib/github.mjs";
import { createLinear } from "./lib/linear.mjs";
import { createMine } from "./lib/mine.mjs";
import { PostError } from "./lib/post.mjs";
import { createRunner } from "./lib/runner.mjs";
import { createService } from "./lib/service.mjs";
import { createSessionOpener } from "./lib/session.mjs";
import { createStore, expandHome } from "./lib/store.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const config = loadConfig(root);
const demo = process.argv.includes("--demo") ? (await import("./demo/demo.mjs")).createDemo() : null;
const problems = demo ? [] : configProblems(config);
if (problems.length) {
  console.error(`Set these in config.local.json (next to config.json):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
const port = Number(process.env.PORT ?? config.port);
const dataDir = demo?.dataDir ?? join(root, "data");

const claudeEnv = { ...process.env, CLAUDE_CONFIG_DIR: expandHome(config.claude.configDir) };
delete claudeEnv.GH_TOKEN;
delete claudeEnv.GITHUB_TOKEN;

const store = createStore({ reviewsDir: demo?.reviewsDir ?? config.reviewsDir, dataDir });
const github = demo?.github ?? createGithub({ repo: config.repo, ghUser: config.ghUser });
const runner = demo?.runner ?? createRunner({
  command: config.claude.command,
  args: config.claude.extraArgs ?? [],
  cwd: expandHome(config.claude.cwd),
  env: claudeEnv,
  jobsDir: join(dataDir, "jobs"),
  repo: config.repo,
  skill: config.claude.skill,
  timeoutMs: (config.claude.timeoutMinutes ?? 30) * 60_000,
  onFinish: (job) => console.log(`[${job.kind}] PR #${job.number} ${job.status}${job.error ? `: ${job.error.message}` : ""}`),
});
const service = createService({ github, store, runner });
const linear = createLinear({ apiKey: demo ? "" : process.env.LINEAR_API_KEY || config.linear?.apiKey || "", endpoint: config.linear?.endpoint });
if (!demo && !linear.enabled) console.log("Linear status is off: set linear.apiKey in config.local.json (or LINEAR_API_KEY) to show ticket status on My PRs.");
const mine = createMine({
  github,
  runner,
  linear,
  openSession: demo?.openSession ?? createSessionOpener({ app: config.claude.desktopApp ?? "", folder: expandHome(config.claude.cwd) }),
  repo: demo ? "acme/storefront" : config.repo,
  team: config.myPrs?.reviewers ?? [],
  assignSelf: config.myPrs?.assignSelf ?? true,
  addressSkill: config.claude.addressSkill ?? "",
  stackSkill: config.claude.stackSkill ?? "",
});

const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};
const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

const send = (res, status, body) => {
  if (res.headersSent) return res.end();
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

const readJson = (req) =>
  new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new PostError("too_large", "Request too large."));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new PostError("bad_json", "Request is not valid JSON."));
      }
    });
    req.on("error", reject);
  });

const handle = async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (!allowedHosts.has(req.headers.host)) return send(res, 403, { error: "Unexpected host." });
  if (req.headers.origin && !allowedHosts.has(req.headers.origin.replace(/^https?:\/\//, ""))) {
    return send(res, 403, { error: "Unexpected origin." });
  }

  if (req.method === "GET" && STATIC[url.pathname]) {
    const [file, type] = STATIC[url.pathname];
    const body = readFileSync(join(root, "public", file));
    res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
    return res.end(body);
  }

  if (req.method === "GET" && url.pathname === "/api/inbox") {
    return send(res, 200, await service.inbox({ refresh: url.searchParams.has("refresh") }));
  }

  if (req.method === "GET" && url.pathname === "/api/mine") {
    return send(res, 200, await mine.list({ refresh: url.searchParams.has("refresh") }));
  }
  if (url.pathname === "/api/mine/sync") {
    if (req.method === "GET") return send(res, 200, await mine.syncPlan());
    if (req.method !== "POST") return send(res, 405, { error: "Method not allowed." });
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "JSON only." });
    const body = await readJson(req);
    const result = await mine.sync(String(body.id ?? ""));
    console.log(`[mine] sync: ${result.message}`);
    return send(res, 200, result);
  }
  const mineMatch = url.pathname.match(/^\/api\/mine\/(\d+)(?:\/([a-z-]+))?$/);
  if (mineMatch) {
    const number = Number(mineMatch[1]);
    if (req.method === "GET" && !mineMatch[2]) return send(res, 200, await mine.detail(number));
    if (req.method !== "POST" || !mineMatch[2]) return send(res, 405, { error: "Method not allowed." });
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "JSON only." });
    await readJson(req);
    const result = await mine.act(number, mineMatch[2]);
    console.log(`[mine] PR #${number} ${mineMatch[2]}: ${result.message ?? `job ${result.job?.status}`}`);
    return send(res, 200, result);
  }

  const match = url.pathname.match(/^\/api\/pr\/(\d+)(?:\/(preview|post|review|job))?$/);
  if (!match) return send(res, 404, { error: "Not found." });
  const number = Number(match[1]);
  const action = match[2];

  if (req.method === "GET" && !action) return send(res, 200, await service.detail(number));
  if (req.method === "GET" && action === "job") return send(res, 200, { job: runner.get(number) });

  if (req.method !== "POST") return send(res, 405, { error: "Method not allowed." });
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
    return send(res, 415, { error: "JSON only." });
  }
  const body = await readJson(req);
  if (action === "preview") return send(res, 200, await service.preview(number, body));
  if (action === "post") {
    const result = await service.post(number, body);
    console.log(`[post] PR #${number} ${result.event} with ${result.posted} comment(s): ${result.url}`);
    return send(res, 200, result);
  }
  if (action === "review") return send(res, 200, { job: runner.start(number) });
  return send(res, 404, { error: "Not found." });
};

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (error instanceof PostError) return send(res, 409, { error: error.message, code: error.code, details: error.details });
    console.error(error);
    return send(res, 500, { error: error.message });
  });
});

server.listen(port, "127.0.0.1", () => {
  const address = `http://127.0.0.1:${port}`;
  console.log(`PR Reviewer running at ${address}`);
  if (process.argv.includes("--open")) spawn("open", [address], { stdio: "ignore", detached: true }).unref();
});
