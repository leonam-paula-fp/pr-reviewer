import { spawn as nodeSpawn } from "node:child_process";

/** The Claude desktop app opens a new Code session for this link, with the prompt filled in and the folder picked. Nothing runs until the person presses send. */
export const sessionUrl = ({ prompt, folder }) => {
  const params = new URLSearchParams();
  params.set("q", prompt);
  if (folder) params.append("folder", folder);
  return `claude://code/new?${params.toString().replace(/\+/g, "%20")}`;
};

export const createSessionOpener = ({ app = "", folder = "", spawn = nodeSpawn, platform = process.platform } = {}) => ({ prompt }) => {
  const url = sessionUrl({ prompt, folder });
  if (platform !== "darwin") return Promise.resolve({ url, opened: false });
  const args = app ? ["-a", app, url] : [url];
  return new Promise((resolve, reject) => {
    const child = spawn("open", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve({ url, opened: true }) : reject(new Error(stderr.trim() || `open exited with code ${code}.`))));
  });
};
