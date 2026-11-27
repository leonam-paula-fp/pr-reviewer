import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const reviewPrompt = ({ number, repo, skill, scratchDir }) =>
  `Run the \`${skill}\` skill on PR #${number} in ${repo}. ` +
  "You are unattended: do not ask questions. " +
  `Put scratch files in \`${scratchDir}\`; save the finished review where the skill's \`Saved:\` line says. ` +
  "Do not modify any working tree: no checkout, reset, stash or commit. " +
  "Do not post, approve, reply or resolve anything on GitHub.";

const tail = (file, bytes = 4000) => {
  if (!existsSync(file)) return "";
  const text = readFileSync(file, "utf8");
  return text.length > bytes ? text.slice(-bytes) : text;
};

const clip = (text, max = 140) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** Reads claude's stream-json log into something a person can follow. */
export const readProgress = (file) => {
  const progress = { steps: 0, last: null, lastText: null, result: null, isError: false, raw: "" };
  if (!existsSync(file)) return progress;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      progress.raw = clip(`${progress.raw} ${line}`, 600);
      continue;
    }
    if (event.type === "assistant") {
      for (const part of event.message?.content ?? []) {
        if (part.type === "tool_use") {
          progress.steps += 1;
          const input = part.input ?? {};
          progress.last = clip(`${part.name}: ${input.description ?? input.command ?? input.file_path ?? input.skill ?? input.pattern ?? ""}`);
        } else if (part.type === "text" && part.text?.trim()) {
          progress.lastText = clip(part.text, 240);
        }
      }
    } else if (event.type === "result") {
      progress.result = String(event.result ?? event.subtype ?? "").trim().slice(0, 8000);
      progress.isError = Boolean(event.is_error);
    }
  }
  return progress;
};

export const createRunner = ({ command, args = [], cwd, env, jobsDir, repo, skill = "pr-review", timeoutMs, spawn = nodeSpawn, onFinish }) => {
  const jobs = new Map();
  mkdirSync(jobsDir, { recursive: true });

  const view = (job) =>
    job && {
      number: job.number,
      kind: job.kind,
      status: job.status,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      error: job.error,
      prompt: job.prompt,
      logFile: job.logFile,
      progress: readProgress(job.logFile),
    };

  return {
    prompt(number) {
      return reviewPrompt({ number, repo, skill, scratchDir: join(jobsDir, "scratch", `pr-${number}`) });
    },

    get(number) {
      return view(jobs.get(Number(number)));
    },

    statuses() {
      return Object.fromEntries([...jobs.values()].map((j) => [j.number, j.status]));
    },

    kinds() {
      return Object.fromEntries([...jobs.values()].filter((j) => j.status === "running").map((j) => [j.number, j.kind]));
    },

    /** One job per PR at a time, whatever its kind. A running job is returned as it is. */
    start(rawNumber, { kind = "review", prompt: taskPrompt } = {}) {
      const number = Number(rawNumber);
      const running = jobs.get(number);
      if (running?.status === "running") return view(running);

      const startedAt = Date.now();
      const logFile = join(jobsDir, `${number}-${kind === "review" ? "" : `${kind}-`}${startedAt}.log`);
      const scratchDir = join(jobsDir, "scratch", `pr-${number}`);
      mkdirSync(scratchDir, { recursive: true });
      const prompt = typeof taskPrompt === "function" ? taskPrompt({ scratchDir }) : reviewPrompt({ number, repo, skill, scratchDir });
      const job = { number, kind, status: "running", startedAt, endedAt: null, error: null, prompt, logFile };
      jobs.set(number, job);

      const finish = (status, error) => {
        if (job.status !== "running") return;
        clearTimeout(job.timer);
        job.status = status;
        job.error = error ?? null;
        job.endedAt = Date.now();
        onFinish?.(view(job));
      };

      const log = openSync(logFile, "a");
      let child;
      try {
        child = spawn(command, ["-p", prompt, "--output-format", "stream-json", "--verbose", ...args], { cwd, env, stdio: ["ignore", log, log] });
      } catch (error) {
        closeSync(log);
        finish("failed", { code: "spawn_failed", message: error.message });
        return view(job);
      }
      closeSync(log);

      job.timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish("failed", { code: "timeout", message: `Stopped after ${Math.round(timeoutMs / 60000)} minutes.` });
      }, timeoutMs);
      job.timer.unref?.();

      child.on("error", (error) => finish("failed", { code: "spawn_failed", message: error.message }));
      child.on("close", (code) => {
        const progress = readProgress(logFile);
        if (code === 0 && !progress.isError) return finish("done");
        const output = `${tail(logFile)} ${progress.result ?? ""}`;
        if (/not logged in|\/login/i.test(output)) {
          return finish("failed", {
            code: "not_logged_in",
            message: "The claude command line is not signed in under the configured profile (`claude.configDir`).",
          });
        }
        return finish("failed", { code: "exit", message: progress.result || progress.raw || `claude exited with code ${code}.` });
      });
      return view(job);
    },
  };
};
