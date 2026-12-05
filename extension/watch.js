/* Release alerts: the user picks repos to watch; when the original project behind a watched repo publishes a new
 * release, the toolbar icon shows a count and the browser can show a notification.
 * For a fork, the "original" is the repo it was forked from (its parent). For a repo that is not a fork, it is itself.
 * Checks are polite: every few hours, one request per watched original, sent with the last ETag so an unchanged answer
 * is cheap. Pure functions only; background.js does the asking and storing. */
(function (root) {
  const CHECK_EVERY_MINUTES = 360;
  const MAX_WATCHES = 50;
  const isName = (s) => typeof s === "string" && /^[\w.-]+\/[\w.-]+$/.test(s) && !s.split("/").some((p) => p === "." || p === "..");

  /** Adds or refreshes a watch. Returns { ok, list } or { ok: false, error }. */
  function addWatch(list, { site, repo, upstream }, now = Date.now()) {
    if (!isName(repo) || !isName(upstream)) return { ok: false, error: "Not a repository name." };
    const rest = (Array.isArray(list) ? list : []).filter((w) => !(w.site === site && w.repo === repo));
    if (rest.length >= MAX_WATCHES) return { ok: false, error: `You can watch up to ${MAX_WATCHES} repositories.` };
    const old = (Array.isArray(list) ? list : []).find((w) => w.site === site && w.repo === repo);
    const keep = old && old.upstream === upstream ? old : {};
    return { ok: true, list: [...rest, { site, repo, upstream, addedAt: keep.addedAt || now, lastTag: keep.lastTag || null,
      lastName: keep.lastName || "", lastUrl: keep.lastUrl || "", lastPublished: keep.lastPublished || null,
      etag: keep.etag || null, unseen: !!keep.unseen, lastCheck: keep.lastCheck || null, lastError: null }] };
  }

  const removeWatch = (list, site, repo) => (Array.isArray(list) ? list : []).filter((w) => !(w.site === site && w.repo === repo));

  /**
   * Applies one check's outcome to a watch. `result` is one of:
   * { kind: "release", tag, name, url, published, etag }, { kind: "unchanged" }, { kind: "none" } (no releases yet),
   * { kind: "error", error }. Returns { watch, isNew }. The first release seen sets the baseline without an alert.
   */
  function applyCheck(watch, result, now = Date.now()) {
    const w = { ...watch, lastCheck: now, lastError: null };
    if (result.kind === "error") return { watch: { ...w, lastError: String(result.error || "check failed").slice(0, 200) }, isNew: false };
    if (result.kind === "unchanged") return { watch: w, isNew: false };
    if (result.kind === "none") return { watch: { ...w, etag: result.etag || null }, isNew: false };
    const isNew = !!w.lastTag && result.tag !== w.lastTag;
    return {
      watch: { ...w, lastTag: result.tag, lastName: String(result.name || result.tag || "").slice(0, 120), lastUrl: result.url || "",
        lastPublished: result.published || null, etag: result.etag || null, unseen: w.unseen || isNew },
      isNew,
    };
  }

  /** Reads GitHub's "latest release" answer into the shape applyCheck takes. Only https links on the site are kept. */
  function readRelease(data, web, etag) {
    if (!data || typeof data.tag_name !== "string") return { kind: "error", error: "GitHub sent an answer fork-scout could not read." };
    const url = typeof data.html_url === "string" && data.html_url.startsWith(`${web}/`) ? data.html_url : "";
    return { kind: "release", tag: data.tag_name.slice(0, 100), name: data.name || data.tag_name, url, published: data.published_at || null, etag };
  }

  const unseenCount = (list) => (Array.isArray(list) ? list : []).filter((w) => w.unseen).length;
  const markSeen = (list, site, repo) => (Array.isArray(list) ? list : []).map((w) => ((site == null || (w.site === site && w.repo === repo)) ? { ...w, unseen: false } : w));

  const api = { CHECK_EVERY_MINUTES, MAX_WATCHES, addWatch, removeWatch, applyCheck, readRelease, unseenCount, markSeen };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ForkScoutWatch = api;
})(typeof self !== "undefined" ? self : this);
