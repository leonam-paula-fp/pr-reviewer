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

const state = { inbox: null, filter: "", number: null, detail: null, loading: false, ui: {}, editing: new Set(), pollTimer: null };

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
  for (const child of children.flat()) {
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
  await loadInbox(true);
  if (state.number) reloadDetail();
});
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

renderDetail();
renderInbox();
await loadInbox();
const fromHash = Number(location.hash.slice(1));
if (fromHash && state.inbox?.prs.some((pr) => pr.number === fromHash)) openPr(fromHash);
