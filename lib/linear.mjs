const ID = /\b([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,6})\b/g;
const URL_ID = /linear\.app\/[^/\s]+\/issue\/([A-Za-z][A-Za-z0-9]{0,9}-\d{1,6})/g;

/** Ticket identifiers a PR points at, most telling first: its title, then Linear links in its body, then its branch name. */
export const ticketIds = ({ title = "", body = "", headRef = "" }) => {
  const out = [];
  const add = (id) => {
    const upper = id.toUpperCase();
    if (!out.includes(upper)) out.push(upper);
  };
  for (const [, key, n] of title.matchAll(ID)) if (/^[A-Z]/.test(key) && key === key.toUpperCase()) add(`${key}-${n}`);
  for (const [, id] of (body ?? "").matchAll(URL_ID)) add(id);
  for (const [, key, n] of headRef.matchAll(ID)) add(`${key}-${n}`);
  return out;
};

const QUERY = `
query($filter: IssueFilter!) {
  issues(filter: $filter, first: 250) {
    nodes { identifier title url state { name type color } }
  }
}`;

/**
 * Reads the workflow state of Linear tickets by identifier. Without an API key it is off and every lookup is empty.
 * Results, including "not found", are cached for `ttlMs` so a list refresh does not hit Linear for every PR.
 */
export const createLinear = ({ apiKey = "", endpoint = "https://api.linear.app/graphql", fetchImpl = globalThis.fetch, now = () => Date.now(), ttlMs = 120_000 } = {}) => {
  const cache = new Map();
  let lastError = null;

  const fetchIssues = async (ids) => {
    const byTeam = new Map();
    for (const id of ids) {
      const [key, n] = id.split("-");
      if (!byTeam.has(key)) byTeam.set(key, []);
      byTeam.get(key).push(Number(n));
    }
    // One request per team: Linear drops the `number` condition inside an `or` branch and returns the team's newest issues.
    const pages = await Promise.all(
      [...byTeam].map(async ([key, numbers]) => {
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: apiKey },
          body: JSON.stringify({ query: QUERY, variables: { filter: { team: { key: { eq: key } }, number: { in: numbers } } } }),
          signal: AbortSignal.timeout(15_000),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.data) throw new Error(json?.errors?.[0]?.message ?? `Linear answered ${res.status}`);
        return json.data.issues.nodes;
      }),
    );
    return pages.flat();
  };

  return {
    enabled: Boolean(apiKey),
    get lastError() {
      return lastError;
    },

    /** Map of identifier → ticket (or null when Linear has no such ticket). Identifiers Linear could not be asked about are left out. */
    async lookup(ids) {
      const result = new Map();
      if (!apiKey) return result;
      const wanted = [...new Set(ids)];
      const stale = wanted.filter((id) => !(cache.has(id) && now() - cache.get(id).at < ttlMs));
      if (stale.length) {
        try {
          const found = new Map();
          for (let i = 0; i < stale.length; i += 100) {
            for (const issue of await fetchIssues(stale.slice(i, i + 100))) found.set(issue.identifier, issue);
          }
          for (const id of stale) {
            const issue = found.get(id);
            cache.set(id, {
              at: now(),
              ticket: issue ? { id, title: issue.title, url: issue.url, state: issue.state.name, type: issue.state.type, color: issue.state.color } : null,
            });
          }
          lastError = null;
        } catch (error) {
          lastError = error.message;
        }
      }
      for (const id of wanted) if (cache.has(id)) result.set(id, cache.get(id).ticket);
      return result;
    },
  };
};

/** The first of a PR's identifiers that Linear knows, or null. */
export const pickTicket = (ids, tickets) => {
  for (const id of ids) if (tickets.get(id)) return tickets.get(id);
  return null;
};
