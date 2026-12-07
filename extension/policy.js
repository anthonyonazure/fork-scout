/* What the extension is allowed to ask GitHub for, and which AI models it offers.
 * Kept in one small file so it can be tested and so a reader can audit every network request shape in one place.
 * Paths are relative to a site's API address (https://api.github.com, or https://<enterprise site>/api/v3). */
(function (root) {
  const NAME = "[\\w.-]+";
  const QUERY = "(\\?[\\w=&.-]*)?";
  // Reads the fork panel needs. Allowed from GitHub pages (through the content script) and from the extension's own pages.
  const SCAN_RE = new RegExp(`^/(repos/${NAME}/${NAME}(/(forks|commits/[^?]+|compare/[^?]+))?|rate_limit)${QUERY}$`);
  // Reads only the search page needs. Allowed from the extension's own pages only.
  const ENCODED = "[A-Za-z0-9%._~!*'()-]+";
  const SEARCH_RE = new RegExp(`^/search/(repositories|code)\\?q=${ENCODED}(&(per_page|page)=\\d{1,3}|&sort=(stars|updated|indexed)|&order=(asc|desc))*$`);
  const README_RE = new RegExp(`^/repos/${NAME}/${NAME}/readme$`);
  const FORK_RE = new RegExp(`^/repos/${NAME}/${NAME}/forks$`);
  // Release alerts: the background worker asks for one original's newest release every few hours.
  const RELEASE_RE = new RegExp(`^/repos/${NAME}/${NAME}/releases/latest$`);
  // Keeping a fork up to date: the reads the sync page needs, and the exact writes it may make (each asked first).
  const WF = "fork-scout-(sync|combine)\\.yml"; // the two fork-scout workflows: keep up to date, and combine forks
  const R = `^/repos/${NAME}/${NAME}`;
  const SYNC_READ_RE = new RegExp(`${R}/(contents/\\.github/workflows/${WF}|actions/workflows/${WF}(/runs\\?[\\w=&.-]*)?|`
    + `actions/runs/\\d{1,20}(/jobs)?|check-runs/\\d{1,20}/annotations|actions/variables/FORK_SCOUT_(AUTO|UPSTREAM)|`
    + `releases/latest|pulls\\?[\\w=&.:%/-]*)$`);
  // The deeper scan reads a repository's file list and individual files by their content id (own pages only).
  const DEEP_READ_RE = new RegExp(`${R}/git/(trees/[0-9a-f]{40}\\?recursive=1|blobs/[0-9a-f]{40})$`);
  // The only outside services the extension calls besides GitHub and Anthropic: OSV (known vulnerabilities) and
  // OpenSSF Scorecard. The background worker builds these addresses itself.
  const OUTSIDE = [
    ["POST", /^https:\/\/api\.osv\.dev\/v1\/querybatch$/],
    ["GET", /^https:\/\/api\.osv\.dev\/v1\/vulns\/[A-Za-z0-9-]{3,60}$/],
    ["GET", new RegExp(`^https://api\\.securityscorecards\\.dev/projects/github\\.com/${NAME}/${NAME}$`)],
  ];
  const SYNC_WRITES = [
    ["PUT", new RegExp(`${R}/contents/\\.github/workflows/${WF}$`)],
    ["POST", new RegExp(`${R}/actions/workflows/${WF}/dispatches$`)],
    ["PUT", new RegExp(`${R}/actions/workflows/${WF}/enable$`)],
    ["POST", new RegExp(`${R}/actions/variables$`)],
    ["PATCH", new RegExp(`${R}/actions/variables/FORK_SCOUT_AUTO$`)],
    ["POST", new RegExp(`${R}/pulls$`)],
  ];

  const noTraversal = (path) => !path.split("?")[0].split("/").some((p) => p === ".." || p === ".");
  const ok = (re, path) => typeof path === "string" && re.test(path) && noTraversal(path);

  /** Read-only requests a GitHub page may ask for (the fork panel). */
  const isAllowedGet = (path) => ok(SCAN_RE, path);
  /** Read-only requests the extension's own pages may ask for: the panel's, plus search and README text. */
  const isAllowedOwnPageGet = (path) => ok(SCAN_RE, path) || ok(SEARCH_RE, path) || ok(README_RE, path) || ok(DEEP_READ_RE, path);
  /** A call to an outside service (OSV or OpenSSF Scorecard); never with credentials. */
  const isOutside = (method, url) => typeof url === "string" && !url.includes("..") && OUTSIDE.some(([m, re]) => m === method && re.test(url));
  /** The single write the extension can make: forking a repo into the token owner's account. */
  const isForkPath = (path) => ok(FORK_RE, path);
  /** The release check made by the background worker itself (never on a page's behalf). */
  const isReleasePath = (path) => ok(RELEASE_RE, path);
  /** Reads the "keep up to date" page needs (the extension's own pages only). */
  const isSyncRead = (path) => ok(SYNC_READ_RE, path);
  /** The writes keeping a fork up to date may make, each shown and confirmed first: add or update the workflow file,
   * start it, turn it on, set its daily switch, and open the pull request it prepared. */
  const isSyncWrite = (method, path) => SYNC_WRITES.some(([m, re]) => m === method && ok(re, path));
  /** Code search answers with matched snippets only when asked for them. */
  const acceptFor = (path) => (/^\/search\/code\?/.test(path) ? "application/vnd.github.text-match+json" : "application/vnd.github+json");

  const MODELS = [
    { id: "claude-opus-5-5", label: "Claude Opus 5.5 (most capable)", fallback: true },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 (cheaper)", fallback: true },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (cheapest)", fallback: false },
  ];
  const DEFAULT_MODEL = MODELS[0].id;
  const modelOrDefault = (id) => (MODELS.some((m) => m.id === id) ? id : DEFAULT_MODEL);
  const AI_ENDPOINT = "https://api.anthropic.com/v1/messages";

  const api = { isAllowedGet, isAllowedOwnPageGet, isOutside, isForkPath, isReleasePath, isSyncRead, isSyncWrite, acceptFor, MODELS, DEFAULT_MODEL, modelOrDefault, AI_ENDPOINT };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ForkScoutPolicy = api;
})(typeof self !== "undefined" ? self : this);
