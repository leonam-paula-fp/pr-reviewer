const GROUPS = [
  ["rerequest", "Re-requested after your review"],
  ["first", "First review"],
  ["waiting", "Reviewed, waiting on author"],
];
const EVENTS = [
  ["APPROVE", "Approve"],
  ["COMMENT", "Comment"],
  ["REQUEST_CHANGES", "Request changes"],
];
const STATE_TEXT = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", COMMENTED: "commented", DISMISSED: "dismissed" };
const STATE_TONE = { APPROVED: "green", CHANGES_REQUESTED: "red", COMMENTED: "", DISMISSED: "" };
const SEV_TONE = { critical: "red", high: "red", medium: "amber", low: "" };

const state = { inbox: null, filter: "", number: null, detail: null, loading: false, ui: {}, editing: new Set(), pollTimer: null, mode: "review", mine: null, mineFilter: "" };

const $ = (id) => document.getElementById(id);

const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "html") el.innerHTML = value;
    else if (value === true) el.setAttribute(key, "");
    else el.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return el;
};

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const inlineMd = (text) =>
  escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/\n/g, "<br>");

const blockMd = (text) => {
  const lines = text.split("\n");
  const bullets = lines.filter((l) => /^\s*[-*]\s+/.test(l));
  if (bullets.length && bullets.length === lines.filter((l) => l.trim()).length) {
    return `<ul>${bullets.map((l) => `<li>${inlineMd(l.replace(/^\s*[-*]\s+/, ""))}</li>`).join("")}</ul>`;
  }
  return inlineMd(text);
};

const ago = (iso) => {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${mins}m ago`;
  if (mins < 60 * 24) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
};

const pill = (text, tone = "", title = null) => h("span", { class: `pill ${tone}`, title }, text);

let inFlight = 0;
const setBusy = (delta) => {
  inFlight += delta;
  $("busy").classList.toggle("on", inFlight > 0);
};

const skeleton = (count, kind) =>
  Array.from({ length: count }, () =>
    h("div", { class: `skeleton ${kind}`, "aria-hidden": "true" }, h("i", {}), h("i", {}), h("i", {})));

const api = async (path, body) => {
  setBusy(1);
  try {
    return await request(path, body);
  } finally {
    setBusy(-1);
  }
};

const request = async (path, body) => {
  let response;
  try {
    response = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  } catch {
    throw Object.assign(new Error("The PR Reviewer server is not running. Start it with `npm start` in the tool folder, then reload."), { code: "server_down" });
  }
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error ?? "Request failed"), { code: data.code, details: data.details });
  return data;
};

const toast = (node, ms = 6000) => {
  const el = $("toast");
  el.replaceChildren(node.nodeType ? node : document.createTextNode(node));
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), ms);
};

const editsKey = (number, sha) => `edits:${number}:${sha}`;
const uiFor = (number, review) => {
  const key = `${number}:${review?.sha ?? "none"}`;
  if (!state.ui[key]) {
    let edits = {};
    try {
      edits = JSON.parse(localStorage.getItem(editsKey(number, review?.sha)) ?? "{}");
    } catch {
      edits = {};
    }
    state.ui[key] = { selected: new Set(), edits, event: null, note: "" };
  }
  return state.ui[key];
};
const saveEdits = (number, sha, edits) => {
  try {
    localStorage.setItem(editsKey(number, sha), JSON.stringify(edits));
  } catch {
    /* storage is a convenience only */
  }
};

/* ---------- inbox ---------- */

const countsPills = (local) => {
  if (!local.hasReview) return [pill("No saved review", "", "The routine has not written a review for this PR yet")];
  const out = [];
  const { counts } = local;
  const high = counts.critical + counts.high;
  if (high) out.push(pill(`${high} high`, "red"));
  if (counts.medium) out.push(pill(`${counts.medium} medium`, "amber"));
  if (counts.low) out.push(pill(`${counts.low} low`));
  if (!local.findings) out.push(pill("No findings", "green"));
  if (local.findings && local.postedFindings) out.push(pill(`${local.postedFindings}/${local.findings} posted`, "green"));
  if (local.stale) out.push(pill("Review outdated", "amber", "The PR has commits newer than the saved review"));
  return out;
};

const rowMeta = (pr) => {
  const parts = [`@${pr.author}`];
  if (pr.myLastReview) parts.push(`you ${STATE_TEXT[pr.myLastReview.state] ?? "reviewed"} ${ago(pr.myLastReview.submittedAt)}`);
  if (pr.group === "rerequest" && pr.newCommitsSinceMyReview) parts.push("new commits");
  if (pr.group === "rerequest" && !pr.newCommitsSinceMyReview) parts.push("no new commits");
  if (!pr.myLastReview) parts.push(`updated ${ago(pr.updatedAt)}`);
  return parts.join(" · ");
};

const FILTER_DEFAULTS = { status: "all", author: "", assignee: "", updated: "any", sort: "updated-desc" };
const STATUS_OPTIONS = [
  ["all", "Status"],
  ["rerequest", "Re-requested"],
  ["first", "First review"],
  ["waiting", "Reviewed, waiting"],
  ["reviewed", "Any I reviewed"],
];
const UPDATED_OPTIONS = [
  ["any", "Updated"],
  ["1", "Last 24 hours"],
  ["3", "Last 3 days"],
  ["7", "Last 7 days"],
  ["older", "Older than 7 days"],
];
const SORT_OPTIONS = [
  ["updated-desc", "⇅ Recent"],
  ["updated-asc", "⇅ Stale"],
  ["created-desc", "⇅ Newest PR"],
  ["created-asc", "⇅ Oldest PR"],
  ["severity", "⇅ Severity"],
  ["author", "⇅ Author"],
];
const UNASSIGNED = "__none__";

const loadFilters = () => {
  try {
    return { ...FILTER_DEFAULTS, ...JSON.parse(localStorage.getItem("inbox-filters") ?? "{}") };
  } catch {
    return { ...FILTER_DEFAULTS };
  }
};
state.filters = loadFilters();
const setFilter = (key, value) => {
  state.filters[key] = value;
  try {
    localStorage.setItem("inbox-filters", JSON.stringify(state.filters));
  } catch {
    /* storage is a convenience only */
  }
  renderInbox();
};

const matchesFilters = (pr, filters, now = Date.now()) => {
  if (filters.status === "reviewed" ? !pr.myLastReview : filters.status !== "all" && pr.group !== filters.status) return false;
  if (filters.author && pr.author !== filters.author) return false;
  if (filters.assignee === UNASSIGNED ? pr.assignees.length : filters.assignee && !pr.assignees.includes(filters.assignee)) return false;
  if (filters.updated !== "any") {
    const days = (now - new Date(pr.updatedAt).getTime()) / 86_400_000;
    if (filters.updated === "older" ? days <= 7 : days > Number(filters.updated)) return false;
  }
  return true;
};

const severityScore = ({ local }) => (local.hasReview ? (local.counts.critical + local.counts.high) * 10_000 + local.counts.medium * 100 + local.counts.low : -1);
const SORTERS = {
  "updated-desc": (a, b) => b.updatedAt.localeCompare(a.updatedAt),
  "updated-asc": (a, b) => a.updatedAt.localeCompare(b.updatedAt),
  "created-desc": (a, b) => b.number - a.number,
  "created-asc": (a, b) => a.number - b.number,
  severity: (a, b) => severityScore(b) - severityScore(a) || b.updatedAt.localeCompare(a.updatedAt),
  author: (a, b) => a.author.localeCompare(b.author) || b.updatedAt.localeCompare(a.updatedAt),
};

const select = (label, key, options) =>
  h("select", {
    class: `pick ${state.filters[key] !== FILTER_DEFAULTS[key] ? "active" : ""}`,
    title: state.filters[key] === FILTER_DEFAULTS[key] ? label : `${label}: ${options.find(([value]) => value === state.filters[key])?.[1] ?? state.filters[key]}`,
    "aria-label": label,
    onchange: (e) => setFilter(key, e.target.value),
  }, options.map(([value, text]) => h("option", { value, selected: value === state.filters[key] }, text)));

const filterBar = () => {
  const prs = state.inbox?.prs ?? [];
  const names = (list) => [...new Set(list)].sort((a, b) => a.localeCompare(b));
  const authors = names([...prs.map((pr) => pr.author), state.filters.author].filter(Boolean));
  const assignees = names([...prs.flatMap((pr) => pr.assignees), state.filters.assignee].filter((n) => n && n !== UNASSIGNED));
  const changed = Object.keys(FILTER_DEFAULTS).some((key) => key !== "sort" && state.filters[key] !== FILTER_DEFAULTS[key]);
  return h("div", { class: "filters" },
    select("Status", "status", STATUS_OPTIONS),
    select("Author", "author", [["", "Author"], ...authors.map((a) => [a, `@${a}`])]),
    select("Assignee", "assignee", [["", "Assignee"], [UNASSIGNED, "No assignee"], ...assignees.map((a) => [a, a === state.inbox?.me ? `@${a} (you)` : `@${a}`])]),
    select("Updated", "updated", UPDATED_OPTIONS),
    select("Sort by", "sort", SORT_OPTIONS),
    changed && h("button", {
      class: "btn link clear",
      title: "Clear filters",
      "aria-label": "Clear filters",
      onclick: () => {
        Object.assign(state.filters, { ...FILTER_DEFAULTS, sort: state.filters.sort });
        setFilter("sort", state.filters.sort);
      },
    }, "✕"),
  );
};

const myReviewPill = (pr) => {
  if (!pr.myLastReview) return null;
  const text = { APPROVED: "You approved", CHANGES_REQUESTED: "You requested changes", COMMENTED: "You commented", DISMISSED: "Your review dismissed" }[pr.myLastReview.state];
  return pill(text ?? "You reviewed", STATE_TONE[pr.myLastReview.state] || "", `Your last review on GitHub, ${ago(pr.myLastReview.submittedAt)}`);
};

let searchBox = null;
const searchNode = () => {
  searchBox ??= h("div", { class: "search" },
    h("input", {
      type: "search",
      placeholder: "Filter by number, title or author",
      oninput: (e) => {
        state.filter = e.target.value;
        renderInbox();
      },
    }),
    h("div", { class: "filters" }),
  );
  searchBox.lastChild.replaceWith(filterBar());
  return searchBox;
};

const renderInbox = () => {
  if (state.mode === "mine") return renderMineList();
  const root = $("inbox");
  const scroll = root.scrollTop;
  const search = searchNode();
  const input = search.firstChild;
  const typing = document.activeElement === input;
  const caret = typing ? [input.selectionStart, input.selectionEnd] : null;
  const keepTyping = () => {
    if (!typing) return;
    input.focus();
    input.setSelectionRange(caret[0], caret[1]);
  };
  if (!state.inbox) {
    root.replaceChildren(search, ...(state.inboxError ? [h("div", { class: "empty" }, state.inboxError)] : skeleton(8, "row")));
    keepTyping();
    return;
  }
  const needle = state.filter.trim().toLowerCase();
  const visible = state.inbox.prs
    .filter((pr) => !needle || `#${pr.number} ${pr.title} ${pr.author}`.toLowerCase().includes(needle))
    .filter((pr) => matchesFilters(pr, state.filters))
    .sort(SORTERS[state.filters.sort] ?? SORTERS["updated-desc"]);
  const nodes = [search];
  renderInbox.order = [];
  const fresh = !renderInbox.shown;
  renderInbox.shown = true;
  for (const [id, label] of GROUPS) {
    const prs = visible.filter((pr) => pr.group === id);
    if (!prs.length) continue;
    nodes.push(h("div", { class: "group" }, `${label} · ${prs.length}`));
    for (const pr of prs) {
      renderInbox.order.push(pr.number);
      nodes.push(
        h("button", { class: `row ${fresh ? "enter" : ""} ${pr.myLastReview ? "reviewed" : ""} ${pr.number === state.number ? "selected" : ""}`, onclick: () => openPr(pr.number) },
          h("div", { class: "title" }, h("span", { class: "num" }, `#${pr.number} `), pr.title),
          h("div", { class: "meta" }, rowMeta(pr)),
          h("div", { class: "pills" },
            pr.group === "rerequest" && pill("Re-request", "amber"),
            pr.group === "first" && pill("First review", "blue"),
            myReviewPill(pr),
            pr.isDraft && pill("Draft"),
            pr.baseRef !== "master" && pill(`→ ${pr.baseRef}`, "", "Base branch is not master"),
            pr.job === "running" && pill("Reviewing…", "blue"),
            countsPills(pr.local),
            pr.others.filter((o) => o.state === "APPROVED").map((o) => pill(`${o.login} ✓`, "green", `${o.login} approved`)),
            pr.others.filter((o) => o.state === "CHANGES_REQUESTED").map((o) => pill(`${o.login} ✗`, "red", `${o.login} requested changes`)),
          ),
        ),
      );
    }
  }
  const total = state.inbox.prs.length;
  if (nodes.length === 1) nodes.push(h("div", { class: "empty" }, total ? "Nothing matches." : "No open PRs are waiting on you."));
  root.replaceChildren(...nodes);
  keepTyping();
  root.scrollTop = scroll;
  $("who").textContent = `@${state.inbox.me} · ${visible.length === total ? `${total} open PRs` : `${visible.length} of ${total} open PRs`}`;
  $("fetched").textContent = `GitHub read ${ago(new Date(state.inbox.fetchedAt).toISOString())}`;
};

const loadInbox = async (refresh = false) => {
  $("refresh").disabled = true;
  $("refresh").classList.add("busy");
  try {
    state.inbox = await api(`/api/inbox${refresh ? "?refresh=1" : ""}`);
    state.inboxError = null;
  } catch (error) {
    state.inboxError = error.code === "server_down" ? error.message : `Could not read GitHub: ${error.message}`;
    if (state.inbox) toast(state.inboxError);
  }
  $("refresh").disabled = false;
  $("refresh").classList.remove("busy");
  renderInbox();
};

/* ---------- detail ---------- */

const currentReview = () => {
  const { detail } = state;
  if (!detail?.reviews.length) return null;
  return detail.reviews.find((r) => r.sha === state.reviewSha) ?? detail.reviews[0];
};

const selectable = (finding) => !finding.posted && !finding.onGithub;

const findingCard = (finding, ui, review) => {
  const { number } = state.detail.pr;
  const done = !selectable(finding);
  const checked = ui.selected.has(finding.id);
  const editing = state.editing.has(finding.id);
  const edited = ui.edits[finding.id] != null && ui.edits[finding.id] !== finding.comment;
  const text = ui.edits[finding.id] ?? finding.comment;
  const where = finding.path
    ? h("span", {}, h("code", {}, `${finding.path}${finding.bodyOnly ? "" : `:${finding.lineText.replace(/`/g, "")}`}`))
    : h("span", {}, "About the PR as a whole");
  const landing =
    finding.anchor.where === "inline"
      ? "posts as an inline comment"
      : `posts in the review summary (${finding.anchor.reason})`;

  return h("div", { class: `finding ${checked ? "checked" : ""} ${done ? "done" : ""}` },
    h("input", {
      type: "checkbox",
      checked: checked || undefined,
      disabled: done || undefined,
      "aria-label": `Select: ${finding.why}`,
      onchange: (e) => {
        if (e.target.checked) ui.selected.add(finding.id);
        else ui.selected.delete(finding.id);
        renderDetail();
      },
    }),
    h("div", {},
      h("div", { class: "fhead" },
        pill(finding.severityLabel, SEV_TONE[finding.severity]),
        h("span", { class: "why", html: inlineMd(finding.why) }),
        finding.posted && h("a", { href: finding.posted.url, target: "_blank", rel: "noreferrer" }, pill(`Posted ${ago(finding.posted.postedAt)} ↗`, "green")),
        finding.onGithub && h("a", { href: finding.onGithub.url ?? state.detail.pr.url, target: "_blank", rel: "noreferrer" }, pill("Already on GitHub ↗", "green")),
        edited && pill("Edited", "blue"),
      ),
      h("div", { class: "where" }, where, ` · ${landing}`),
      editing
        ? h("textarea", {
            "aria-label": "Comment text",
            oninput: (e) => {
              ui.edits[finding.id] = e.target.value;
              saveEdits(number, review.sha, ui.edits);
            },
          }, text)
        : h("div", { class: "text", html: inlineMd(text) }),
      !done &&
        h("div", { class: "actions" },
          h("button", {
            class: "btn link",
            onclick: () => {
              if (editing) state.editing.delete(finding.id);
              else state.editing.add(finding.id);
              renderDetail();
            },
          }, editing ? "Done editing" : "Edit text"),
          edited &&
            h("button", {
              class: "btn link",
              onclick: () => {
                delete ui.edits[finding.id];
                saveEdits(number, review.sha, ui.edits);
                state.editing.delete(finding.id);
                renderDetail();
              },
            }, "Restore original"),
        ),
    ),
  );
};

const jobNotice = (detail) => {
  const { job } = detail;
  const start = h("button", { class: "btn", onclick: () => startReview() }, detail.reviews.length ? "Review again with Claude" : "Review with Claude");
  const copy = h("button", {
    class: "btn",
    onclick: async () => {
      await navigator.clipboard.writeText(detail.reviewPrompt);
      toast("Prompt copied. Paste it into a Claude session.");
    },
  }, "Copy prompt instead");
  if (job?.status === "running") {
    return h("div", { class: "notice blue" }, h("strong", {}, "Claude is reviewing this PR…"), h("span", { class: "dim" }, `started ${ago(new Date(job.startedAt).toISOString())}`), h("span", {}, `${job.progress.steps} step${job.progress.steps === 1 ? "" : "s"} so far`), (job.progress.last || job.progress.lastText) && h("pre", {}, [job.progress.last, job.progress.lastText].filter(Boolean).join("\n")));
  }
  if (job?.status === "failed") {
    return h("div", { class: "notice red" },
      h("strong", {}, "The review did not run."),
      h("span", {}, job.error?.message ?? ""),
      job.error?.code === "not_logged_in" && h("span", { class: "dim" }, "Sign in once in a terminal, then try again."),
      start, copy,
      h("span", { class: "dim" }, `Log: ${job.logFile}`),
    );
  }
  return null;
};

const renderDetail = () => {
  if (state.mode === "mine") return renderMineDetail();
  const root = $("detail");
  if (state.loading && !state.detail) {
    renderDetail.shown = null;
    return root.replaceChildren(h("div", { class: "head" }, skeleton(1, "title")), h("div", { class: "body" }, skeleton(4, "card")));
  }
  root.classList.toggle("enter", Boolean(state.detail) && renderDetail.shown !== state.detail.pr.number);
  renderDetail.shown = state.detail?.pr.number ?? null;
  if (state.detailError) return root.replaceChildren(h("div", { class: "empty" }, state.detailError));
  if (!state.detail) return root.replaceChildren(h("div", { class: "empty" }, "Pick a pull request on the left."));

  const scroll = root.scrollTop;
  const { detail } = state;
  const { pr } = detail;
  const review = currentReview();
  const ui = uiFor(pr.number, review);

  const groupPill = pr.group === "rerequest" ? pill("Re-request after your review", "amber") : pr.group === "first" ? pill("First review", "blue") : pill("Waiting on author");
  const history = [];
  if (pr.myLastReview) {
    history.push(h("a", { href: pr.myLastReview.url, target: "_blank", rel: "noreferrer" }, `You ${STATE_TEXT[pr.myLastReview.state]} ${ago(pr.myLastReview.submittedAt)}`));
    history.push(
      pr.newCommitsSinceMyReview
        ? ` · ${pr.commitsSinceMyReview ?? "new"} commit${pr.commitsSinceMyReview === 1 ? "" : "s"} since`
        : " · no commits since",
    );
    if (detail.myThreads.total) history.push(` · your threads: ${detail.myThreads.resolved} resolved, ${detail.myThreads.open} open`);
  } else {
    history.push("You have not reviewed this PR yet.");
  }

  const head = h("div", { class: "head" },
    h("h2", {}, h("a", { href: pr.url, target: "_blank", rel: "noreferrer" }, `#${pr.number}`), ` ${pr.title}`),
    h("div", { class: "dim" },
      `@${pr.author} · `, h("code", {}, pr.headRef), " → ", h("code", {}, pr.baseRef),
      ` · ${pr.changedFiles} files +${pr.additions}/−${pr.deletions} · head `, h("code", {}, pr.headSha.slice(0, 7)), " · ",
      h("a", { href: pr.url, target: "_blank", rel: "noreferrer" }, "Open on GitHub ↗"), " · ",
      h("a", { href: `${pr.url}/files`, target: "_blank", rel: "noreferrer" }, "Files ↗"),
    ),
    h("div", { class: "line" }, groupPill, pr.isDraft && pill("Draft"), h("span", { class: "dim" }, ...history)),
    h("div", { class: "line" },
      h("span", { class: "dim" }, "Reviewers:"),
      detail.reviewers.length
        ? detail.reviewers.map((r) => {
            const label = [r.isMe ? "you" : r.login];
            if (r.state) label.push(STATE_TEXT[r.state]);
            else if (r.requested) label.push("requested");
            if (r.comments) label.push(`${r.comments} comment${r.comments === 1 ? "" : "s"}`);
            return pill(label.join(" · "), r.state ? STATE_TONE[r.state] : "", r.isBot ? "Bot" : null);
          })
        : h("span", { class: "dim" }, "nobody yet"),
    ),
  );

  const body = h("div", { class: "body" });
  const notice = jobNotice(detail);
  if (notice) body.append(notice);

  if (!review) {
    if (detail.job?.status !== "running") {
      body.append(
        h("div", { class: "notice" },
          h("strong", {}, "No saved review for this PR."),
          h("span", { class: "dim" }, "The routine has not reviewed it, or it was reviewed before reviews were saved to disk."),
          detail.job?.status !== "failed" && h("button", { class: "btn primary", onclick: () => startReview() }, "Review with Claude"),
        ),
      );
    }
  } else {
    if (review.stale && detail.job?.status !== "running") {
      body.append(
        h("div", { class: "notice" },
          h("strong", {}, "This review is older than the PR."),
          h("span", {}, "Reviewed at ", h("code", {}, review.sha), ", head is now ", h("code", {}, pr.headSha.slice(0, 7)), ". Lines may have moved."),
          detail.job?.status !== "failed" && h("button", { class: "btn", onclick: () => startReview() }, "Review again with Claude"),
        ),
      );
    }
    if (detail.reviews.length > 1) {
      body.append(
        h("div", { class: "toolbar" },
          h("span", { class: "dim" }, "Saved reviews:"),
          detail.reviews.map((r) =>
            h("button", { class: `btn small ${r.sha === review.sha ? "primary" : ""}`, onclick: () => { state.reviewSha = r.sha; renderDetail(); } }, `${r.sha} · ${r.mode ?? "full"}`),
          ),
        ),
      );
    }
    body.append(
      h("div", { class: "verdictline" },
        h("span", { class: "dim" }, `Routine review at ${review.sha} (${review.mode}${review.deltaSince ? ` since ${review.deltaSince}` : ""}), saved ${ago(new Date(review.savedAt).toISOString())}. It suggests `),
        h("strong", {}, (review.verdict ?? "no verdict").replace("_", " ")),
        review.verdictReason ? h("span", { html: ` — ${inlineMd(review.verdictReason)}` }) : null,
      ),
    );

    const open = review.findings.filter(selectable);
    const pick = (test) => () => {
      ui.selected = new Set(open.filter(test).map((f) => f.id));
      renderDetail();
    };
    if (review.findings.length) {
      body.append(
        h("div", { class: "toolbar" },
          h("span", { class: "dim" }, "Select:"),
          h("button", { class: "btn small", onclick: pick(() => true), disabled: !open.length || undefined }, "All"),
          h("button", { class: "btn small", onclick: pick((f) => f.severity !== "low"), disabled: !open.length || undefined }, "High + Medium"),
          h("button", { class: "btn small", onclick: pick((f) => f.severity === "high" || f.severity === "critical"), disabled: !open.length || undefined }, "High"),
          h("button", { class: "btn small", onclick: pick(() => false) }, "None"),
        ),
        ...review.findings.map((f) => findingCard(f, ui, review)),
      );
    } else {
      body.append(h("div", { class: "notice blue" }, "The routine found nothing to comment on."));
    }

    if (review.summary) {
      body.append(h("details", { class: "section", open: true }, h("summary", {}, "Summary"), h("div", { class: "content", html: blockMd(review.summary) })));
    }
    for (const section of review.sections) {
      body.append(h("details", { class: "section" }, h("summary", {}, `${section.name} (read only)`), h("div", { class: "content", html: blockMd(section.text) })));
    }
  }

  if (detail.myThreads.total) {
    body.append(
      h("details", { class: "section" },
        h("summary", {}, `Your earlier comments on this PR (${detail.myThreads.resolved} resolved, ${detail.myThreads.open} open)`),
        h("div", { class: "content" },
          h("ul", {}, detail.myThreads.items.map((t) =>
            h("li", {},
              pill(t.resolved ? "Resolved" : "Open", t.resolved ? "green" : "amber"), " ",
              h("code", {}, `${t.path}${t.line ? `:${t.line}` : ""}`), " ",
              h("a", { href: t.url, target: "_blank", rel: "noreferrer" }, t.excerpt), t.replies ? ` (${t.replies} repl${t.replies === 1 ? "y" : "ies"})` : "",
            ),
          )),
        ),
      ),
    );
  }

  const selectedCount = review ? review.findings.filter((f) => ui.selected.has(f.id) && selectable(f)).length : 0;
  const canPost = ui.event && (ui.event === "APPROVE" || selectedCount > 0 || ui.note.trim());
  const bar = h("div", { class: "bar" },
    h("div", { class: "note" },
      h("textarea", {
        placeholder: "Optional note for the top of the review",
        "aria-label": "Review note",
        oninput: (e) => {
          ui.note = e.target.value;
          $("post").disabled = !(ui.event && (ui.event === "APPROVE" || selectedCount > 0 || ui.note.trim()));
        },
      }, ui.note),
    ),
    h("span", {}, review ? `${selectedCount} of ${review.findings.length} comments selected` : "No comments"),
    h("span", { class: "spacer" }),
    h("div", { class: "seg", role: "group", "aria-label": "Verdict" },
      EVENTS.map(([id, label]) =>
        h("button", { class: ui.event === id ? `on ${id}` : "", "aria-pressed": String(ui.event === id), onclick: () => { ui.event = ui.event === id ? null : id; renderDetail(); } }, label),
      ),
    ),
    h("button", { id: "post", class: "btn primary", disabled: !canPost || undefined, onclick: () => openPreview() }, "Post review…"),
  );

  root.replaceChildren(head, body, bar);
  root.scrollTop = scroll;
};

const openPr = async (number) => {
  clearTimeout(state.pollTimer);
  state.number = number;
  state.detail = null;
  state.detailError = null;
  state.reviewSha = null;
  state.editing = new Set();
  state.loading = true;
  history.replaceState(null, "", `#${number}`);
  renderInbox();
  renderDetail();
  await reloadDetail();
};

const reloadDetail = async () => {
  const number = state.number;
  if (!number) return;
  try {
    const detail = await api(`/api/pr/${number}`);
    if (state.number !== number) return;
    state.detail = detail;
    state.detailError = null;
  } catch (error) {
    if (state.number !== number) return;
    state.detailError = `Could not load #${number}: ${error.message}`;
  }
  state.loading = false;
  renderDetail();
  if (state.detail?.job?.status === "running") pollJob(number);
};

const pollJob = (number) => {
  clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(async () => {
    if (state.number !== number) return;
    try {
      const { job } = await api(`/api/pr/${number}/job`);
      if (job?.status === "running") {
        state.detail.job = job;
        renderDetail();
        pollJob(number);
      } else {
        await Promise.all([reloadDetail(), loadInbox()]);
        if (job?.status === "done") toast(`Review of #${number} finished.`);
      }
    } catch {
      pollJob(number);
    }
  }, 5000);
};

const startReview = async () => {
  const number = state.number;
  try {
    const { job } = await api(`/api/pr/${number}/review`, {});
    state.detail.job = job;
    renderDetail();
    loadInbox();
    pollJob(number);
  } catch (error) {
    toast(`Could not start the review: ${error.message}`);
  }
};

/* ---------- confirmation ---------- */

const closeModal = () => {
  $("modal").hidden = true;
  $("modal").replaceChildren();
};

const nextInColumn = (number) => {
  const order = renderInbox.order ?? [];
  const at = order.indexOf(number);
  return at === -1 ? null : order[at + 1] ?? null;
};

const openPreview = async () => {
  const { pr } = state.detail;
  const review = currentReview();
  const ui = uiFor(pr.number, review);
  const selectedIds = review ? review.findings.filter((f) => ui.selected.has(f.id) && selectable(f)).map((f) => f.id) : [];
  const edits = Object.fromEntries(selectedIds.filter((id) => ui.edits[id] != null).map((id) => [id, ui.edits[id]]));
  const request = { reviewSha: review?.sha ?? null, selectedIds, edits, event: ui.event, note: ui.note };

  let preview;
  try {
    preview = await api(`/api/pr/${pr.number}/preview`, request);
  } catch (error) {
    toast(error.message);
    return;
  }

  const eventLabel = EVENTS.find(([id]) => id === request.event)[1];
  const blocked = preview.blockers.length > 0;
  let acked = !preview.needsSecondReviewAck;
  const confirm = h("button", { class: "btn primary", disabled: blocked || !acked || undefined }, `Post: ${eventLabel}`);
  const status = h("span", { class: "dim" });

  confirm.addEventListener("click", async () => {
    confirm.disabled = true;
    cancel.disabled = true;
    status.replaceChildren(h("span", { class: "spinner" }), "Posting to GitHub…");
    try {
      const result = await api(`/api/pr/${pr.number}/post`, { ...request, hash: preview.hash, allowSecondReview: preview.needsSecondReviewAck ? acked : undefined });
      closeModal();
      ui.selected = new Set();
      ui.event = null;
      ui.note = "";
      toast(h("span", {}, `Posted on #${pr.number}. `, h("a", { href: result.url, target: "_blank", rel: "noreferrer" }, "Open the review ↗")), 10000);
      const next = nextInColumn(pr.number);
      if (next && state.number === pr.number) {
        loadInbox(true);
        await openPr(next);
      } else await Promise.all([reloadDetail(), loadInbox(true)]);
    } catch (error) {
      status.textContent = "";
      cancel.disabled = false;
      scroll.prepend(h("div", { class: "notice red" }, h("strong", {}, "Not posted."), h("span", {}, error.message)));
      if (error.code === "unknown_outcome") confirm.disabled = true;
      else if (error.code !== "blocked" && error.code !== "changed") confirm.disabled = false;
    }
  });
  const cancel = h("button", { class: "btn", onclick: closeModal }, "Cancel");

  const scroll = h("div", { class: "scroll" },
    preview.blockers.map((b) => h("div", { class: "notice red" }, h("strong", {}, "Blocked."), h("span", {}, b.message), b.url && h("a", { href: b.url, target: "_blank", rel: "noreferrer" }, "See it ↗"))),
    preview.warnings.map((w) => h("div", { class: "notice" }, h("span", {}, w.message), w.url && h("a", { href: w.url, target: "_blank", rel: "noreferrer" }, "See it ↗"))),
    preview.needsSecondReviewAck &&
      h("label", { class: "notice" },
        h("input", {
          type: "checkbox",
          onchange: (e) => {
            acked = e.target.checked;
            confirm.disabled = blocked || !acked;
          },
        }),
        "Post another review at this commit anyway",
      ),
    h("div", { class: "label" }, "Verdict"),
    h("div", {}, pill(eventLabel, request.event === "APPROVE" ? "green" : request.event === "REQUEST_CHANGES" ? "red" : "blue"), ` on commit `, h("code", {}, preview.payload.commit_id.slice(0, 7))),
    h("div", { class: "label" }, `Inline comments (${preview.payload.comments.length})`),
    preview.payload.comments.length
      ? preview.payload.comments.map((c) =>
          h("div", { class: "sent" },
            h("div", { class: "where" }, h("code", {}, `${c.path}:${c.start_line ? `${c.start_line}–` : ""}${c.line}`)),
            h("div", { html: inlineMd(c.body) }),
          ),
        )
      : h("div", { class: "dim" }, "None."),
    h("div", { class: "label" }, "Review summary text"),
    preview.payload.body ? h("div", { class: "sent", html: inlineMd(preview.payload.body) }) : h("div", { class: "dim" }, "Empty."),
  );

  $("modal").replaceChildren(
    h("div", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-label": "Confirm review" },
      h("h3", {}, `This is exactly what will be posted on #${pr.number}`),
      scroll,
      h("div", { class: "foot" }, status, h("span", { class: "spacer" }), cancel, confirm),
    ),
  );
  $("modal").hidden = false;
};

/* ---------- boot ---------- */

$("refresh").addEventListener("click", async () => {
  if (state.mode === "mine") {
    await loadMine(true);
    if (state.number) reloadMineDetail();
    return;
  }
  await loadInbox(true);
  if (state.number) reloadDetail();
});
for (const button of $("mode").querySelectorAll("button")) button.addEventListener("click", () => setMode(button.dataset.mode));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("modal").hidden && !$("modal").querySelector(".foot .btn:disabled")) closeModal();
});

const resizer = $("resizer");
const INBOX_MIN = 280;
const setInboxWidth = (px, save = true) => {
  const width = Math.round(Math.min(Math.max(px, INBOX_MIN), Math.max(INBOX_MIN, window.innerWidth * 0.7)));
  document.documentElement.style.setProperty("--inbox-w", `${width}px`);
  if (!save) return;
  try {
    localStorage.setItem("inbox-width", String(width));
  } catch {
    /* storage is a convenience only */
  }
};
try {
  const saved = Number(localStorage.getItem("inbox-width"));
  if (saved) setInboxWidth(saved, false);
} catch {
  /* storage is a convenience only */
}
resizer.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  resizer.setPointerCapture(e.pointerId);
  document.body.classList.add("resizing");
  const move = (ev) => setInboxWidth(ev.clientX);
  const stop = () => {
    document.body.classList.remove("resizing");
    resizer.removeEventListener("pointermove", move);
    resizer.removeEventListener("pointerup", stop);
    resizer.removeEventListener("pointercancel", stop);
  };
  resizer.addEventListener("pointermove", move);
  resizer.addEventListener("pointerup", stop);
  resizer.addEventListener("pointercancel", stop);
});
resizer.addEventListener("dblclick", () => {
  document.documentElement.style.removeProperty("--inbox-w");
  try {
    localStorage.removeItem("inbox-width");
  } catch {
    /* storage is a convenience only */
  }
});
resizer.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  e.preventDefault();
  setInboxWidth($("inbox").offsetWidth + (e.key === "ArrowRight" ? 24 : -24));
});

const hashMatch = location.hash.match(/^#(mine\/)?(\d+)?$/);
let savedMode = "review";
try {
  savedMode = localStorage.getItem("mode") === "mine" ? "mine" : "review";
} catch {
  /* storage is a convenience only */
}
const startMode = hashMatch ? (hashMatch[1] ? "mine" : location.hash.length > 1 ? "review" : savedMode) : savedMode;
const fromHash = Number(hashMatch?.[2]);

/* ---------- my PRs ---------- */

const CI_TEXT = { fail: "CI failing", pending: "CI running", pass: "CI passing", none: "No checks" };
const CI_TONE = { fail: "red", pending: "blue", pass: "green", none: "" };
const DECISION = { APPROVED: ["Approved", "green"], CHANGES_REQUESTED: ["Changes requested", "red"], REVIEW_REQUIRED: ["Review required", ""] };
const MINE_GROUPS = [
  ["action", "Needs you"],
  ["waiting", "Waiting on reviewers"],
  ["ready", "Approved, ready to merge"],
  ["draft", "Drafts"],
];
const JOB_TEXT = { address: "Addressing comments…", ci: "Fixing CI…", conflicts: "Resolving conflicts…", review: "Reviewing…" };

const setMode = async (mode, { open = null } = {}) => {
  clearTimeout(state.pollTimer);
  state.mode = mode;
  state.number = null;
  state.detail = null;
  state.detailError = null;
  renderDetail.shown = null;
  try {
    localStorage.setItem("mode", mode);
  } catch {
    /* storage is a convenience only */
  }
  for (const button of $("mode").querySelectorAll("button")) {
    const on = button.dataset.mode === mode;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  }
  $("who").textContent = "";
  $("fetched").textContent = "";
  history.replaceState(null, "", mode === "mine" ? "#mine" : "#");
  renderInbox();
  renderDetail();
  if (mode === "mine") {
    await loadMine();
    if (open && state.mine?.prs.some((pr) => pr.number === open)) openMine(open);
  } else {
    await loadInbox();
    if (open && state.inbox?.prs.some((pr) => pr.number === open)) openPr(open);
  }
};

const loadMine = async (refresh = false) => {
  $("refresh").disabled = true;
  $("refresh").classList.add("busy");
  try {
    state.mine = await api(`/api/mine${refresh ? "?refresh=1" : ""}`);
    state.mineError = null;
  } catch (error) {
    state.mineError = error.code === "server_down" ? error.message : `Could not read GitHub: ${error.message}`;
    if (state.mine) toast(state.mineError);
  }
  $("refresh").disabled = false;
  $("refresh").classList.remove("busy");
  renderInbox();
};

const ticketPill = (ticket, { link = false } = {}) => {
  if (!ticket) return null;
  const tip = `${ticket.id}: ${ticket.title}\nLinear status: ${ticket.state}`;
  const attrs = { class: `pill ticket ${ticket.type}`, title: tip, style: `--state: ${ticket.color}` };
  const content = [h("span", { class: "dot" }), `${ticket.id} · ${ticket.state}`];
  return link ? h("a", { ...attrs, href: ticket.url, target: "_blank", rel: "noreferrer" }, ...content, " ↗") : h("span", attrs, ...content);
};

const minePills = (pr, { link = false } = {}) => {
  const s = pr.status;
  return [
    ticketPill(pr.ticket, { link }),
    pr.job && pill(JOB_TEXT[pr.job] ?? "Claude working…", "blue"),
    s.ci !== "none" && pill(s.ci === "fail" ? `${s.failing.length} check${s.failing.length === 1 ? "" : "s"} failing` : CI_TEXT[s.ci], CI_TONE[s.ci]),
    s.conflicts && pill("Conflicts", "red"),
    s.behind && pill("Behind base", "amber"),
    s.awaitingMe > 0 && pill(`${s.awaitingMe} comment${s.awaitingMe === 1 ? "" : "s"} to answer`, "amber"),
    s.awaitingMe === 0 && s.openThreads.length > 0 && pill(`${s.openThreads.length} open thread${s.openThreads.length === 1 ? "" : "s"}`, "", "You replied last"),
    DECISION[s.reviewDecision] && s.reviewDecision !== "REVIEW_REQUIRED" && pill(...DECISION[s.reviewDecision]),
    pr.reviews.filter((r) => r.state === "APPROVED").map((r) => pill(`${r.login} ✓`, "green", `${r.login} approved`)),
    s.missingReviewers.length > 0 && pill(`${s.missingReviewers.length} reviewer${s.missingReviewers.length === 1 ? "" : "s"} missing`, "", s.missingReviewers.map((l) => `@${l}`).join(", ")),
    s.needsAssign && pill("Not assigned", "", "You are not an assignee"),
    pr.baseRef !== "master" && pill(`→ ${pr.baseRef}`, "", "Base branch is not master"),
  ];
};

let mineSearch = null;
const renderMineList = () => {
  const root = $("inbox");
  const scroll = root.scrollTop;
  mineSearch ??= h("div", { class: "search sync-bar" },
    h("input", {
      type: "search",
      placeholder: "Filter by number, title, branch or ticket",
      oninput: (e) => {
        state.mineFilter = e.target.value;
        const input = e.target;
        const caret = [input.selectionStart, input.selectionEnd];
        renderMineList();
        input.focus();
        input.setSelectionRange(...caret);
      },
    }),
    h("button", { class: "btn", title: "Compare every open PR with its base and open one Claude Code session that updates them all", onclick: () => confirmSync() }, "Sync with base…"),
  );
  if (!state.mine) {
    root.replaceChildren(mineSearch, ...(state.mineError ? [h("div", { class: "empty" }, state.mineError)] : skeleton(8, "row")));
    return;
  }
  const needle = state.mineFilter.trim().toLowerCase();
  const visible = state.mine.prs.filter((pr) => !needle || `#${pr.number} ${pr.title} ${pr.headRef} ${pr.ticket ? `${pr.ticket.id} ${pr.ticket.state}` : ""}`.toLowerCase().includes(needle));
  const nodes = [mineSearch];
  for (const [id, label] of MINE_GROUPS) {
    const prs = visible.filter((pr) => pr.status.group === id);
    if (!prs.length) continue;
    nodes.push(h("div", { class: "group" }, `${label} · ${prs.length}`));
    for (const pr of prs) {
      nodes.push(
        h("button", { class: `row ${pr.number === state.number ? "selected" : ""}`, onclick: () => openMine(pr.number) },
          h("div", { class: "title" }, h("span", { class: "num" }, `#${pr.number} `), pr.title),
          h("div", { class: "meta" }, `${pr.headRef} · updated ${ago(pr.updatedAt)}`),
          h("div", { class: "pills" }, minePills(pr)),
        ),
      );
    }
  }
  const total = state.mine.prs.length;
  if (nodes.length === 1) nodes.push(h("div", { class: "empty" }, total ? "Nothing matches." : "You have no open PRs."));
  root.replaceChildren(...nodes);
  root.scrollTop = scroll;
  const needYou = state.mine.prs.filter((pr) => pr.status.group === "action").length;
  $("who").textContent = `@${state.mine.me} · ${total} open PR${total === 1 ? "" : "s"}${needYou ? `, ${needYou} need you` : ""}`;
  const linearNote = state.mine.linear?.error ? ` · Linear unavailable: ${state.mine.linear.error}` : "";
  $("fetched").textContent = `GitHub read ${ago(new Date(state.mine.fetchedAt).toISOString())}${linearNote}`;
};

const openMine = async (number) => {
  clearTimeout(state.pollTimer);
  state.number = number;
  state.detail = null;
  state.detailError = null;
  state.loading = true;
  history.replaceState(null, "", `#mine/${number}`);
  renderInbox();
  renderDetail();
  await reloadMineDetail();
};

const reloadMineDetail = async () => {
  const number = state.number;
  if (!number || state.mode !== "mine") return;
  try {
    const detail = await api(`/api/mine/${number}`);
    if (state.number !== number || state.mode !== "mine") return;
    state.detail = detail;
    state.detailError = null;
  } catch (error) {
    if (state.number !== number) return;
    state.detailError = `Could not load #${number}: ${error.message}`;
  }
  state.loading = false;
  renderDetail();
  if (state.detail?.job?.status === "running") pollMineJob(number);
};

const pollMineJob = (number) => {
  clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(async () => {
    if (state.number !== number || state.mode !== "mine") return;
    try {
      const { job } = await api(`/api/pr/${number}/job`);
      if (job?.status === "running") {
        state.detail.job = job;
        renderDetail();
        pollMineJob(number);
      } else {
        await Promise.all([reloadMineDetail(), loadMine(true)]);
        if (job?.status === "done") toast(`Claude finished on #${number}. Its summary is at the top of the PR.`);
      }
    } catch {
      pollMineJob(number);
    }
  }, 5000);
};

const act = async (action, button) => {
  const number = state.number;
  if (button) {
    button.disabled = true;
    button.classList.add("busy");
  }
  try {
    const result = await api(`/api/mine/${number}/${action}`, {});
    if (result.job) {
      state.detail.job = result.job;
      renderDetail();
      loadMine();
      pollMineJob(number);
      return;
    }
    toast(result.message);
    await Promise.all([reloadMineDetail(), loadMine(true)]);
  } catch (error) {
    toast(error.message, 9000);
    if (button) {
      button.disabled = false;
      button.classList.remove("busy");
    }
  }
};

const confirmTask = (action, what) => {
  const { pr, tasks, prompts } = state.detail;
  const prompt = prompts?.[action] ?? "";
  const go = h("button", { class: "btn primary", onclick: () => { closeModal(); act(action); } }, "Open in Claude Code");
  const copy = h("button", {
    class: "btn",
    onclick: async () => {
      await navigator.clipboard.writeText(prompt);
      toast("Prompt copied.");
    },
  }, "Copy prompt");
  $("modal").replaceChildren(
    h("div", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-label": tasks[action] },
      h("h3", {}, `${tasks[action]} on #${pr.number}`),
      h("div", { class: "scroll" },
        h("p", {}, what),
        h("p", {}, "This opens a new Claude Code session in the desktop app with the prompt below filled in. Nothing runs until you press send there, and you follow and steer every step in that session."),
        h("p", {}, "The prompt has Claude work in a worktree, push to ", h("code", {}, pr.headRef), " without force-pushing, never merge, and ask you before it posts anything on GitHub."),
        h("pre", { class: "prompt" }, prompt),
      ),
      h("div", { class: "foot" }, h("span", { class: "spacer" }), h("button", { class: "btn", onclick: closeModal }, "Cancel"), copy, go),
    ),
  );
  $("modal").hidden = false;
  go.focus();
};

const syncDialog = (...children) => {
  $("modal").replaceChildren(h("div", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-label": "Sync with base" }, h("h3", {}, "Update your PRs with their base"), ...children));
  $("modal").hidden = false;
};

const syncRowState = (pr) => {
  const pills = [];
  if (pr.conflicts) pills.push(pill("conflicts", "red"));
  else if (pr.behindBy) pills.push(pill(`${pr.behindBy} behind`, "amber"));
  else if (pr.behindBy == null) pills.push(pill("not compared", "amber"));
  if (pr.parent) pills.push(pr.parentListed ? pill(`after #${pr.parent}`, "blue", `Stacked on #${pr.parent}: updated after it moves`) : pill(`on #${pr.parent}`, "blue", `Stacked on #${pr.parent}`));
  if (pr.isDraft) pills.push(pill("draft"));
  return pills;
};

const confirmSync = async () => {
  const cancel = h("button", { class: "btn", onclick: closeModal }, "Cancel");
  syncDialog(h("div", { class: "scroll" }, h("p", { class: "dim" }, "Comparing each open PR with its base on GitHub…"), skeleton(4, "row")), h("div", { class: "foot" }, h("span", { class: "spacer" }), cancel));
  cancel.focus();
  let plan;
  try {
    plan = await api("/api/mine/sync");
  } catch (error) {
    syncDialog(h("div", { class: "scroll" }, h("p", {}, `Could not read GitHub: ${error.message}`)), h("div", { class: "foot" }, h("span", { class: "spacer" }), h("button", { class: "btn", onclick: closeModal }, "Close")));
    return;
  }
  if ($("modal").hidden) return;
  if (!plan.prs.length) {
    const close = h("button", { class: "btn primary", onclick: closeModal }, "Close");
    syncDialog(h("div", { class: "scroll" }, h("p", {}, `All ${plan.upToDate} open PR${plan.upToDate === 1 ? " is" : "s are"} up to date with ${plan.upToDate === 1 ? "its base" : "their bases"}.`)), h("div", { class: "foot" }, h("span", { class: "spacer" }), close));
    close.focus();
    return;
  }
  const go = h("button", {
    class: "btn primary",
    onclick: async (e) => {
      e.currentTarget.disabled = true;
      try {
        const result = await api("/api/mine/sync", { id: plan.id });
        closeModal();
        toast(result.message);
      } catch (error) {
        e.currentTarget.disabled = false;
        toast(error.message, 9000);
      }
    },
  }, "Open in Claude Code");
  const copy = h("button", {
    class: "btn",
    onclick: async () => {
      await navigator.clipboard.writeText(plan.prompt);
      toast("Prompt copied.");
    },
  }, "Copy prompt");
  syncDialog(
    h("div", { class: "scroll" },
      h("p", {}, `${plan.prs.length} PR${plan.prs.length === 1 ? " needs" : "s need"} ${plan.prs.length === 1 ? "its" : "their"} base merged in${plan.upToDate ? `; ${plan.upToDate} already up to date` : ""}. In this order:`),
      h("ul", { class: "sync-list" }, plan.prs.map((pr) =>
        h("li", {},
          h("a", { href: pr.url, target: "_blank", rel: "noreferrer" }, `#${pr.number}`), " ", pr.title, " ",
          h("span", { class: "dim" }, h("code", {}, pr.headRef), " → ", h("code", {}, pr.baseRef)), " ", ...syncRowState(pr),
        ),
      )),
      h("p", {}, "This opens one new Claude Code session in the desktop app with the prompt below filled in. Nothing runs until you press send there. Claude updates a PR on GitHub when it has no conflicts, and merges and resolves it in a worktree when it does. It never force-pushes, never merges a PR, and asks you before it posts anything on GitHub."),
      h("pre", { class: "prompt" }, plan.prompt),
    ),
    h("div", { class: "foot" }, h("span", { class: "spacer" }), cancel, copy, go),
  );
  go.focus();
};

const card = (title, tone, ...children) => h("div", { class: `card ${tone}` }, h("div", { class: "card-title" }, title), ...children);

const mineJobNotice = (job, tasks) => {
  if (!job) return null;
  const label = tasks[job.kind] ?? "Review";
  if (job.status === "running") {
    return h("div", { class: "notice blue" },
      h("strong", {}, `Claude: ${label.toLowerCase()}…`),
      h("span", { class: "dim" }, `started ${ago(new Date(job.startedAt).toISOString())} · ${job.progress.steps} step${job.progress.steps === 1 ? "" : "s"}`),
      (job.progress.last || job.progress.lastText) && h("pre", {}, [job.progress.last, job.progress.lastText].filter(Boolean).join("\n")),
    );
  }
  if (job.status === "failed") {
    return h("div", { class: "notice red" },
      h("strong", {}, `${label} did not finish.`),
      h("span", {}, job.error?.message ?? ""),
      h("span", { class: "dim" }, `Log: ${job.logFile}`),
    );
  }
  return h("details", { class: "notice green summary", open: true },
    h("summary", {}, h("strong", {}, `${label}: Claude finished ${ago(new Date(job.endedAt).toISOString())}`)),
    job.progress.result && h("div", { class: "content", html: blockMd(job.progress.result) }),
    h("div", { class: "dim" }, `Log: ${job.logFile}`),
  );
};

const renderMineDetail = () => {
  const root = $("detail");
  if (state.loading && !state.detail) {
    renderDetail.shown = null;
    return root.replaceChildren(h("div", { class: "head" }, skeleton(1, "title")), h("div", { class: "body" }, skeleton(4, "card")));
  }
  root.classList.toggle("enter", Boolean(state.detail) && renderDetail.shown !== state.detail.pr.number);
  renderDetail.shown = state.detail?.pr.number ?? null;
  if (state.detailError) return root.replaceChildren(h("div", { class: "empty" }, state.detailError));
  if (!state.detail) return root.replaceChildren(h("div", { class: "empty" }, "Pick one of your pull requests on the left."));

  const scroll = root.scrollTop;
  const { pr, job, tasks, team, me } = state.detail;
  const s = pr.status;
  const running = job?.status === "running";
  const taskButton = (action, text, what, primary = false) =>
    h("button", { class: `btn ${primary ? "primary" : ""}`, disabled: running || undefined, title: running ? "Claude is already working on this PR" : null, onclick: () => confirmTask(action, what) }, text);
  const actionButton = (action, text, { primary = false, disabled = false, title = null } = {}) =>
    h("button", { class: `btn ${primary ? "primary" : ""}`, disabled: disabled || undefined, title, onclick: (e) => act(action, e.currentTarget) }, text);

  const head = h("div", { class: "head" },
    h("h2", {}, h("a", { href: pr.url, target: "_blank", rel: "noreferrer" }, `#${pr.number}`), ` ${pr.title}`),
    h("div", { class: "dim" },
      h("code", {}, pr.headRef), " → ", h("code", {}, pr.baseRef),
      ` · ${pr.changedFiles} files +${pr.additions}/−${pr.deletions} · head `, h("code", {}, pr.headSha.slice(0, 7)), " · ",
      h("a", { href: pr.url, target: "_blank", rel: "noreferrer" }, "Open on GitHub ↗"), " · ",
      h("a", { href: `${pr.url}/checks`, target: "_blank", rel: "noreferrer" }, "Checks ↗"),
    ),
    h("div", { class: "line" }, minePills(pr, { link: true })),
  );

  const body = h("div", { class: "body" });
  const notice = mineJobNotice(job, tasks);
  if (notice) body.append(notice);

  // Reviewers and assignee
  const reviewerPills = [...new Set([...pr.requestedReviewers, ...pr.reviews.map((r) => r.login), ...team.filter((l) => l !== me)])].map((login) => {
    const review = pr.reviews.find((r) => r.login === login);
    if (review) return pill(`${login} · ${STATE_TEXT[review.state] ?? review.state.toLowerCase()}`, STATE_TONE[review.state] || "");
    if (pr.requestedReviewers.includes(login)) return pill(`${login} · requested`, "blue");
    return pill(`${login} · not requested`, "", "On your team list");
  });
  const teamTodo = [s.missingReviewers.length && `request ${s.missingReviewers.map((l) => `@${l}`).join(", ")}`, state.detail.assignSelf && s.needsAssign && "assign you"].filter(Boolean);
  body.append(
    card("Reviewers", teamTodo.length ? "amber" : "green",
      h("div", { class: "line" }, reviewerPills.length ? reviewerPills : h("span", { class: "dim" }, "Nobody yet")),
      h("div", { class: "line" }, h("span", { class: "dim" }, "Assignees: "), pr.assignees.length ? pr.assignees.map((a) => pill(a === me ? "you" : a)) : h("span", { class: "dim" }, "none")),
      h("div", { class: "card-actions" },
        actionButton("team", "Add team + assign me", { primary: teamTodo.length > 0, disabled: !teamTodo.length, title: teamTodo.length ? `Will ${teamTodo.join(" and ")}` : "Already done" }),
        h("span", { class: "dim" }, teamTodo.length ? `Will ${teamTodo.join(" and ")}.` : team.length ? "Your team is on it and you are assigned." : "Set myPrs.reviewers in config.local.json."),
      ),
    ),
  );

  // CI
  const seen = new Set();
  const failing = s.failing.filter((c) => !seen.has(`${c.name}|${c.url}`) && seen.add(`${c.name}|${c.url}`));
  body.append(
    card(`Checks · ${CI_TEXT[s.ci]}`, CI_TONE[s.ci] || "",
      h("div", { class: "dim" }, `${s.passed} passed · ${failing.length} failed · ${s.pending} running`),
      failing.length > 0 && h("ul", { class: "checks" }, failing.map((c) => h("li", {}, pill("failed", "red"), " ", c.url ? h("a", { href: c.url, target: "_blank", rel: "noreferrer" }, `${c.name} ↗`) : c.name))),
      failing.length > 0 &&
        h("div", { class: "card-actions" },
          taskButton("ci", "Fix CI with Claude", `Claude reads the failing checks' logs (${failing.map((c) => c.name).join(", ")}), fixes the cause, and skips failures that are flaky or not from this PR.`, true),
          actionButton("rerun", "Re-run failed jobs", { disabled: !failing.some((c) => c.runId), title: "Re-runs the failed jobs of each GitHub Actions run" }),
        ),
    ),
  );

  // Branch
  const behind = pr.behindBy ?? (s.behind ? 1 : 0);
  const branchTone = s.conflicts ? "red" : behind ? "amber" : "green";
  const branchText = s.conflicts
    ? `Conflicts with ${pr.baseRef}`
    : behind
      ? `${pr.behindBy ?? "Some"} commit${pr.behindBy === 1 ? "" : "s"} behind ${pr.baseRef}`
      : s.mergeable === "UNKNOWN"
        ? "GitHub is still checking mergeability"
        : `Up to date with ${pr.baseRef}`;
  body.append(
    card(`Branch · ${branchText}`, branchTone,
      h("div", { class: "dim" }, `Merge state: ${String(s.mergeState ?? "unknown").toLowerCase()}`),
      (s.conflicts || behind > 0) &&
        h("div", { class: "card-actions" },
          !s.conflicts && actionButton("update-branch", "Update branch", { primary: true, title: `Merges ${pr.baseRef} into ${pr.headRef} on GitHub` }),
          taskButton("conflicts", s.conflicts ? "Resolve conflicts with Claude" : "Merge base with Claude", `Claude merges origin/${pr.baseRef} into ${pr.headRef}, resolves each conflict keeping both sides' intent, runs the type check and lint on what it touched, and pushes the merge.`, s.conflicts),
        ),
    ),
  );

  // Comments
  const threads = s.openThreads;
  body.append(
    card(`Comments · ${threads.length ? `${threads.length} unresolved, ${s.awaitingMe} waiting on you` : "none open"}`, s.awaitingMe ? "amber" : "green",
      threads.length > 0 &&
        h("ul", { class: "threads" }, threads.map((t) =>
          h("li", {},
            pill(t.awaitingMe ? "Your turn" : "You replied", t.awaitingMe ? "amber" : ""), t.outdated && pill("Outdated"), " ",
            h("code", {}, `${t.path}${t.line ? `:${t.line}` : ""}`), " ", h("span", { class: "dim" }, `@${t.by}${t.isBot ? " (bot)" : ""}: `),
            h("a", { href: t.url, target: "_blank", rel: "noreferrer" }, t.excerpt), t.replies ? h("span", { class: "dim" }, ` (${t.replies} repl${t.replies === 1 ? "y" : "ies"})`) : null,
          ),
        )),
      threads.length > 0 &&
        h("div", { class: "card-actions" },
          taskButton("address", "Address comments with Claude", `Claude reads the ${threads.length} unresolved thread${threads.length === 1 ? "" : "s"}, changes the code where a comment is right, pushes, and gives you a suggested reply for each thread. You post the replies.`, s.awaitingMe > 0),
          h("a", { class: "btn", href: `${pr.url}/files`, target: "_blank", rel: "noreferrer" }, "Reply on GitHub ↗"),
        ),
    ),
  );

  root.replaceChildren(head, body);
  root.scrollTop = scroll;
};

await setMode(startMode, { open: fromHash || null });
