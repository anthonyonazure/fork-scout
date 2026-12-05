/* The sites fork-scout works on: github.com, plus any GitHub Enterprise site the user adds in Settings.
 * Pure functions only (no network, no storage) so they run in every part of the extension and under node.
 * A site record is { id, web, api, autoOpen, aiAllowed }. Tokens are kept apart from these records, by site id. */
(function (root) {
  const GITHUB_ID = "github.com";
  const GITHUB = Object.freeze({ id: GITHUB_ID, web: "https://github.com", api: "https://api.github.com", autoOpen: false, aiAllowed: true });

  const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
  const HOST_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})+(?::\\d{1,5})?$`);
  const NAME_RE = /^[\w.-]+$/;

  /** "Mycompany.ghe.com", "https://mycompany.ghe.com/some/repo" or "github.example.com:8443" -> the bare host, or null. */
  function cleanHost(input) {
    let s = String(input == null ? "" : input).trim().toLowerCase();
    if (!s) return null;
    if (/^http:\/\//.test(s)) return null; // tokens never travel over plain http
    s = s.replace(/^https:\/\//, "").split(/[/?#]/)[0];
    if (s.includes("@")) return null;
    return HOST_RE.test(s) ? s : null;
  }

  /** Where a site's REST API lives when the user has not said otherwise. */
  const defaultApi = (host) => (host === GITHUB_ID ? GITHUB.api : `https://${host}/api/v3`);

  /**
   * Checks an API address for a site. It must be https, and on the site itself or on its "api." sub-site,
   * so a typo can never send that site's token somewhere unrelated.
   */
  function cleanApi(input, host) {
    let u;
    try { u = new URL(String(input || "").trim()); } catch (e) { return null; }
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return null;
    if (u.host !== host && u.host !== `api.${host}`) return null;
    const path = u.pathname.replace(/\/+$/, "");
    if (path && !/^(\/[\w.-]+)+$/.test(path)) return null;
    return `${u.origin}${path}`;
  }

  /** Builds a site record from what the user typed in Settings. Returns { ok, site } or { ok: false, error }. */
  function makeSite(hostInput, apiInput) {
    const id = cleanHost(hostInput);
    if (!id) return { ok: false, error: "That does not look like a site address. Type it like github.mycompany.com or mycompany.ghe.com, starting with https if you include it." };
    if (id === GITHUB_ID) return { ok: false, error: "github.com is already built in." };
    const api = cleanApi(apiInput && String(apiInput).trim() ? apiInput : defaultApi(id), id);
    if (!api) return { ok: false, error: `The API address must start with https:// and be on ${id} (usually https://${id}/api/v3).` };
    return { ok: true, site: { id, web: `https://${id}`, api, autoOpen: false, aiAllowed: false } };
  }

  /** The stored list, cleaned: github.com always first, enterprise sites re-validated, duplicates dropped. */
  function normalizeSites(stored) {
    const out = [];
    const seen = new Set();
    for (const s of Array.isArray(stored) ? stored : []) {
      if (!s || typeof s !== "object") continue;
      if (s.id === GITHUB_ID) {
        if (seen.has(GITHUB_ID)) continue;
        seen.add(GITHUB_ID);
        out.unshift({ ...GITHUB, autoOpen: s.autoOpen === true, aiAllowed: s.aiAllowed !== false });
        continue;
      }
      const made = makeSite(s.id, s.api);
      if (!made.ok || seen.has(made.site.id)) continue;
      seen.add(made.site.id);
      out.push({ ...made.site, autoOpen: s.autoOpen === true, aiAllowed: s.aiAllowed === true });
    }
    if (!seen.has(GITHUB_ID)) out.unshift({ ...GITHUB });
    return out;
  }

  const findById = (sites, id) => sites.find((s) => s.id === id) || null;
  const findByOrigin = (sites, origin) => sites.find((s) => s.web === String(origin || "").toLowerCase()) || null;

  /** The browser permissions an enterprise site needs: its pages (for the panel) and its API (for reading). */
  function permissionOrigins(site) {
    const list = [`${site.web}/*`, `${new URL(site.api).origin}/*`];
    return [...new Set(list)];
  }

  /** Top-level GitHub paths that are not owner names, so /settings/profile is never read as a repo. */
  const RESERVED = new Set(["about", "account", "apps", "codespaces", "collections", "contact", "customer-stories", "dashboard",
    "enterprise", "enterprises", "events", "explore", "features", "issues", "login", "logout", "marketplace", "new", "notifications",
    "orgs", "organizations", "pricing", "pulls", "search", "security", "sessions", "settings", "site", "sponsors", "stars", "team",
    "topics", "trending", "users", "readme", "signup", "join"]);

  /** Owner and repo from a page path like /owner/repo/issues/4, or null. */
  function repoFromPath(pathname) {
    const parts = String(pathname || "").split("/").filter(Boolean);
    if (parts.length < 2 || RESERVED.has(parts[0].toLowerCase())) return null;
    if (!NAME_RE.test(parts[0]) || !NAME_RE.test(parts[1])) return null;
    const repo = parts[1].replace(/\.git$/i, "");
    if (!repo || repo === "." || repo === "..") return null;
    return { owner: parts[0], repo };
  }

  /**
   * Reads what the user typed in a search box: "owner/repo", "https://site/owner/repo/...", or "site/owner/repo".
   * Returns { site, owner, repo } for a known site, or { error }.
   */
  function parseRepoInput(text, sites, defaultId = GITHUB_ID) {
    const s = String(text || "").trim();
    if (!s) return { error: "Type a repository like owner/name." };
    const short = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(s);
    if (short) {
      const site = findById(sites, defaultId) || sites[0];
      return { site, owner: short[1], repo: short[2] };
    }
    const host = cleanHost(s);
    if (!host) return { error: "Type a repository like owner/name, or paste its address." };
    const site = findById(sites, host);
    if (!site) return { error: `${host} is not one of your sites. Add it in Settings first.` };
    const rest = s.replace(/^https:\/\//i, "").slice(host.length);
    const found = repoFromPath(rest.split(/[?#]/)[0]);
    return found ? { site, ...found } : { error: "That address does not point at a repository." };
  }

  /** True for "owner/repo" made of safe characters, with no "." or ".." part that could climb out of a path. */
  const isRepoName = (s) => typeof s === "string" && /^[\w.-]+\/[\w.-]+$/.test(s) && !s.split("/").some((p) => p === "." || p === "..");

  /** The web address of a repository on a site. Built from validated parts, never taken from an API answer. */
  function repoUrl(site, fullName) {
    const parts = String(fullName || "").split("/");
    if (parts.length !== 2 || !parts.every((p) => NAME_RE.test(p) && p !== "." && p !== "..")) return null;
    return `${site.web}/${parts.map(encodeURIComponent).join("/")}`;
  }

  const api = { GITHUB_ID, GITHUB, cleanHost, defaultApi, cleanApi, makeSite, normalizeSites, findById, findByOrigin,
    permissionOrigins, repoFromPath, parseRepoInput, isRepoName, repoUrl };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ForkScoutHosts = api;
})(typeof self !== "undefined" ? self : this);
