import { chromium } from "playwright-core";

const URL = process.env.DEMO_URL ?? "http://127.0.0.1:4778/";
const W = 1280;
const H = 800;
const BAND = 88;
const started = Date.now();
const log = (text) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${text}`);

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({
  viewport: { width: W, height: H },
  colorScheme: "light",
  recordVideo: { dir: "raw", size: { width: W, height: H } },
});
const page = await context.newPage();
page.on("pageerror", (error) => log(`PAGE ERROR ${error.message}`));

await page.addInitScript(({ band }) => {
  localStorage.clear();
  const css = `
    html { height: calc(100% - ${band}px) !important; }
    #modal { bottom: ${band}px !important; }
    #toast { bottom: ${band + 20}px !important; }
    #vx-band { position: fixed; left: 0; right: 0; bottom: 0; height: ${band}px; background: #101828; color: #fff; display: flex; align-items: center; justify-content: center; padding: 0 60px; z-index: 9000; font: 500 25px/1.3 -apple-system, "Helvetica Neue", sans-serif; text-align: center; }
    #vx-band span { transition: opacity .28s ease, transform .28s ease; }
    #vx-band span.out { opacity: 0; transform: translateY(8px); }
    #vx-cursor { position: fixed; left: 0; top: 0; width: 26px; height: 26px; z-index: 9999; pointer-events: none; filter: drop-shadow(0 2px 3px rgba(0,0,0,.35)); }
    #vx-ring { position: fixed; width: 44px; height: 44px; margin: -22px 0 0 -22px; border-radius: 50%; border: 3px solid #2f6fed; z-index: 9998; pointer-events: none; opacity: 0; }
    #vx-ring.go { animation: vx-ring .45s ease-out; }
    @keyframes vx-ring { from { opacity: .9; transform: scale(.3); } to { opacity: 0; transform: scale(1.25); } }
    #vx-card { position: fixed; inset: 0; z-index: 9500; background: #101828; color: #fff; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; font-family: -apple-system, "Helvetica Neue", sans-serif; transition: opacity .5s ease; text-align: center; }
    #vx-card.out { opacity: 0; pointer-events: none; }
    #vx-card h1 { font-size: 76px; margin: 0; letter-spacing: -2px; }
    #vx-card p { font-size: 34px; margin: 0; color: #c9d3e6; max-width: 1000px; line-height: 1.35; }
    #vx-card code { font: 600 28px ui-monospace, Menlo, monospace; background: #1d2a44; padding: 10px 18px; border-radius: 10px; color: #fff; }
    #vx-card ol { font-size: 30px; color: #c9d3e6; text-align: left; line-height: 1.7; margin: 8px 0 0; }
    #vx-card .tag { font-size: 22px; color: #8fa3c7; margin-top: 22px; }
  `;
  const boot = () => {
    document.head.append(Object.assign(document.createElement("style"), { textContent: css }));
    const band = Object.assign(document.createElement("div"), { id: "vx-band" });
    band.append(document.createElement("span"));
    const cursor = Object.assign(document.createElement("div"), { id: "vx-cursor" });
    cursor.innerHTML = '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 2l15 11-7 1.2L8.5 21z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    const ring = Object.assign(document.createElement("div"), { id: "vx-ring" });
    const card = Object.assign(document.createElement("div"), { id: "vx-card" });
    document.body.append(band, cursor, ring, card);
    document.addEventListener("mousemove", (e) => { cursor.style.transform = `translate(${e.clientX - 3}px, ${e.clientY - 2}px)`; }, true);
    document.addEventListener("mousedown", (e) => {
      ring.style.left = `${e.clientX}px`;
      ring.style.top = `${e.clientY}px`;
      ring.classList.remove("go");
      void ring.offsetWidth;
      ring.classList.add("go");
    }, true);
    window.vx = {
      caption: (text) => {
        const span = band.firstChild;
        span.classList.add("out");
        setTimeout(() => { span.textContent = text; span.classList.remove("out"); }, 260);
      },
      card: (html) => { card.innerHTML = html; card.classList.remove("out"); },
      hideCard: () => card.classList.add("out"),
    };
  };
  if (document.body) boot();
  else document.addEventListener("DOMContentLoaded", boot);
}, { band: BAND });

const wait = (ms) => page.waitForTimeout(ms);
const caption = async (text, ms = 0) => {
  log(`caption: ${text}`);
  await page.evaluate((t) => window.vx.caption(t), text);
  if (ms) await wait(ms);
};

let mouse = { x: W / 2, y: 500 };
const glide = async (x, y, ms = 650) => {
  const steps = Math.max(8, Math.round(ms / 16));
  const from = { ...mouse };
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    await page.mouse.move(from.x + (x - from.x) * e, from.y + (y - from.y) * e);
    await wait(14);
  }
  mouse = { x, y };
};
const centre = async (target) => {
  const locator = typeof target === "string" ? page.locator(target).first() : target;
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error(`No box for ${target}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
};
const hover = async (target, ms = 650) => {
  const c = await centre(target);
  await glide(c.x, c.y, ms);
  return c;
};
const click = async (target, { pause = 350 } = {}) => {
  await hover(target);
  await wait(180);
  await page.mouse.down();
  await wait(70);
  await page.mouse.up();
  await wait(pause);
};
const row = (number) => page.locator("#inbox .row", { hasText: `#${number} ` });
const type = (text, delay = 38) => page.keyboard.type(text, { delay });

/* ---------- title ---------- */
await page.goto(URL);
await page.evaluate(() => window.vx.card("<h1>PR Reviewer</h1><p>Your review queue on one screen</p><div class='tag'>Demo with made-up pull requests</div>"));
await page.mouse.move(mouse.x, mouse.y);
await page.waitForSelector("#inbox .row");
await wait(3200);
await caption("Every open PR waiting on you, grouped by why it is there.");
await page.evaluate(() => window.vx.hideCard());
await wait(900);

/* ---------- inbox ---------- */
await hover(row(412), 800);
await wait(900);
await hover(row(421), 800);
await wait(700);
await hover(row(405), 800);
await wait(1300);

await caption("Search, filter and sort the list.");
await click('#inbox input[type="search"]');
await type("cart", 130);
log(`search: "${await page.inputValue('#inbox input[type="search"]')}" rows=${await page.locator("#inbox .row").count()}`);
await wait(1700);
await page.keyboard.press("Meta+A");
await page.keyboard.press("Backspace");
await wait(500);
await hover('#inbox select[title^="Status"]');
await page.mouse.down();
await page.mouse.up();
await page.selectOption('#inbox select[title^="Status"]', "rerequest");
await wait(1900);
await hover('#inbox select[title^="Status"]', 200);
await page.mouse.down();
await page.mouse.up();
await page.selectOption('#inbox select[title^="Status"]', "all");
await wait(900);

await caption("Drag the list wider when titles get cut.");
const grip = await hover("#resizer", 700);
await page.mouse.down();
await glide(grip.x + 110, grip.y, 900);
await page.mouse.up();
await wait(1100);

/* ---------- a PR ---------- */
await caption("Open a PR to see who reviewed it and what changed since your last review.");
await click(row(412));
await page.waitForSelector("#detail .finding");
await wait(700);
await hover("#detail .head .line >> nth=0", 800);
await wait(1500);
await hover("#detail .head .line >> nth=1", 600);
await wait(1700);

await caption("The findings from your AI review are listed. Nothing is ticked for you.");
await hover("#detail .verdictline", 700);
await wait(2600);

await caption("Tick the comments you agree with.");
await click("#detail .finding >> nth=0 >> input[type=checkbox]", { pause: 700 });
await click("#detail .finding >> nth=1 >> input[type=checkbox]", { pause: 1100 });

await caption("Reword any comment before it goes out.");
await click('#detail .finding >> nth=1 >> button:has-text("Edit text")', { pause: 500 });
const editor = page.locator("#detail .finding >> nth=1 >> textarea");
await click(editor, { pause: 200 });
await page.keyboard.press("Meta+ArrowDown");
await type(" Happy to pair on this if useful.", 42);
await wait(700);
await page.locator("#detail .finding >> nth=1").evaluate((el) => el.scrollIntoView({ block: "center", behavior: "smooth" }));
await wait(600);
await click('#detail .finding >> nth=1 >> button:has-text("Done editing")', { pause: 900 });
log(`editors open after done: ${await page.locator("#detail .finding textarea").count()}`);

await caption("Choose your verdict and add a note.");
await click('#detail .seg button:has-text("Request changes")', { pause: 600 });
await click("#detail .bar textarea", { pause: 200 });
await type("Single items look right now. Bundles still need the same fix.", 36);
await wait(900);

await caption("Before anything is posted, you see exactly what will be sent.");
await click("#post", { pause: 300 });
await page.waitForSelector("#modal .dialog");
await wait(900);
await hover("#modal .scroll", 700);
await wait(1200);
await page.mouse.wheel(0, 260);
await wait(2200);

await caption("One click posts one review. The same comment can never be posted twice.");
await click('#modal button:has-text("Post:")', { pause: 200 });
await page.waitForSelector("#toast:not([hidden])");
await wait(1600);
await caption("Then the next PR in the list opens by itself.");
await page.waitForSelector("#detail .finding");
await wait(3200);

/* ---------- review with Claude ---------- */
await caption("No review for a PR yet? Start one with Claude from the same screen.");
await click(row(425));
await page.waitForSelector('#detail button:has-text("Review with Claude")');
await wait(1400);
await click('#detail button:has-text("Review with Claude")', { pause: 1200 });
await caption("It runs your review skill in the background. Claude never posts by itself.");
await page.waitForSelector("#detail .finding", { timeout: 30000 });
await caption("When it finishes, the findings appear, ready to tick.");
await hover("#detail .finding >> nth=0", 800);
await wait(3600);

/* ---------- posted is locked ---------- */
await caption("Back on the first PR: what you posted is marked, and locked.");
await click(row(412));
await page.waitForSelector("#detail .finding");
await hover("#detail .finding >> nth=0", 800);
await wait(3800);

/* ---------- end ---------- */
await page.evaluate(() =>
  window.vx.card(
    "<h1 style='font-size:64px'>Try it</h1><code>github.com/leonam-paula-fp/pr-reviewer</code>" +
      "<ol><li>Clone it. It needs Node 20 and the <b>gh</b> command line.</li><li>Put your repo and GitHub login in <b>config.local.json</b>.</li><li>Run <b>npm start</b>.</li></ol>" +
      "<div class='tag'>Runs on your machine · posts as you · no API keys</div>",
  ),
);
await caption("");
await wait(6500);

const video = page.video();
await context.close();
await browser.close();
console.log(`VIDEO ${await video.path()}`);
