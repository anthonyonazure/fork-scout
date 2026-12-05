/* Rules for remembering GitHub answers, to stay inside GitHub's hourly request allowance.
 * Pure functions only; background.js does the storing (in session storage, which lives in memory and is cleared
 * when the browser closes, so fork code is never written to disk).
 * - Fresh (younger than FRESH_MS): answer from memory, no request at all.
 * - Stale: ask GitHub "has this changed?" with the saved ETag. An unchanged answer (304) is cheap and,
 *   with a token, does not count against the hourly limit.
 * - Refresh: the user asked for new results, so skip the fresh window but still send the ETag. */
(function (root) {
  const FRESH_MS = 10 * 60 * 1000;
  const MAX_ENTRY = 1500000; // characters; a bigger answer is used once and not remembered
  const MAX_TOTAL = 7000000; // stay well inside the browser's 10 MB session storage

  /** "fresh", "revalidate" (have an ETag to send) or "miss". */
  function decide(entry, now, { refresh = false } = {}) {
    if (!entry || typeof entry.t !== "number") return "miss";
    if (!refresh && now - entry.t < FRESH_MS) return "fresh";
    return entry.etag ? "revalidate" : "miss";
  }

  /** Which keys to drop, oldest first, so the total fits. `index` is { key: { t, n } } where n is its size. */
  function evict(index, maxTotal = MAX_TOTAL) {
    const keys = Object.keys(index).sort((a, b) => index[a].t - index[b].t);
    let total = keys.reduce((sum, k) => sum + index[k].n, 0);
    const drop = [];
    for (const k of keys) {
      if (total <= maxTotal) break;
      total -= index[k].n;
      drop.push(k);
    }
    return drop;
  }

  const keyFor = (siteId, path) => `c:${siteId}${path}`;
  const storable = (size) => size <= MAX_ENTRY;

  const api = { FRESH_MS, MAX_ENTRY, MAX_TOTAL, decide, evict, keyFor, storable };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ForkScoutCache = api;
})(typeof self !== "undefined" ? self : this);
