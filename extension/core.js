/* Shared by the GitHub page panel and the full results page: asks GitHub (through the background worker),
 * compares each recently active fork with the original, scans what changed, and ranks the results.
 * Forks with no commits of their own are kept (marked untouched) so the screens can hide or show them. */
(function (root) {
  const Scan = root.ForkScoutScan;
  const LIMIT_NO_TOKEN = 12; // about 14 requests a scan, against GitHub's 60 an hour without a token
  const LIMIT_WITH_TOKEN = 30;
  const DAY = 86400000;

  /** One read request, sent through the background worker. `site` is only honoured from the extension's own pages. */
  const ask = (site, path, opts = {}) => chrome.runtime.sendMessage({ type: "github-get", site, path, refresh: !!opts.refresh });
  const daysSince = (iso, now = Date.now()) => Math.max(0, Math.floor((now - new Date(iso).getTime()) / DAY));

  /** The date of the newest commit on the fork's branch: its own newest commit, or the shared one it stopped at. */
  function lastCommitDate(cmp) {
    const commits = cmp.commits || [];
    const head = cmp.ahead_by > 0 && commits.length ? commits[commits.length - 1] : cmp.merge_base_commit;
    const c = head && head.commit;
    return (c && ((c.committer && c.committer.date) || (c.author && c.author.date))) || null;
  }

  /** A repo's licence as GitHub detected it: an SPDX id like "MIT", "none", or "unrecognised" (a licence file GitHub could not identify). */
  function licenceOf(repo) {
    const l = repo && repo.license;
    if (!l) return "none";
    if (!l.spdx_id || l.spdx_id === "NOASSERTION") return "unrecognised";
    return String(l.spdx_id).slice(0, 40);
  }

  /** Plain words for a fork's licence, and whether it differs from the original's. */
  function licenceNote(forkLicence, upstreamLicence) {
    const say = (l) => (l === "none" ? "no licence" : l === "unrecognised" ? "an unrecognised licence" : l);
    const differs = !!upstreamLicence && forkLicence !== upstreamLicence;
    return { differs, text: differs ? `licence ${say(forkLicence)}, differs from the original (${say(upstreamLicence)})` : `licence: ${say(forkLicence)}` };
  }

  const slimFork = (f) => ({
    full_name: f.full_name, owner: { login: f.owner && f.owner.login }, name: f.name, default_branch: f.default_branch,
    stargazers_count: f.stargazers_count || 0, pushed_at: f.pushed_at, created_at: f.created_at,
    description: f.description || "", language: f.language || "", topics: Array.isArray(f.topics) ? f.topics : [],
    licence: licenceOf(f),
  });

  function makeRow(R, fork, cmp, now = Date.now()) {
    const files = cmp.files || [];
    const unique = cmp.ahead_by > 0;
    const scan = Scan.scanCompare(R, files);
    const daysIdle = daysSince(fork.pushed_at, now);
    const tier = Scan.tier({ daysIdle, behind: cmp.behind_by, filesTotal: files.length, files: files.map((f) => f.filename) });
    return {
      fork: slimFork(fork), scan, tier, daysIdle, unique, neverPushed: false,
      ahead: cmp.ahead_by, behind: cmp.behind_by, lastCommit: lastCommitDate(cmp),
      fingerprint: Scan.fingerprint(cmp),
      cmp: {
        ahead_by: cmp.ahead_by, behind_by: cmp.behind_by,
        files: files.map((f) => ({ filename: f.filename, status: f.status, changes: f.changes, patch: f.patch })),
        fileListCut: files.length >= R.fileCap,
        titles: (cmp.commits || []).slice(-20).reverse().map((c) => c.commit.message.split("\n")[0].slice(0, 100)),
      },
    };
  }

  /** A fork nobody has pushed to since it was copied: no commits of its own, and no request needed to know it. */
  function neverPushedRow(fork, now = Date.now()) {
    return {
      fork: slimFork(fork), scan: null, tier: 3, daysIdle: daysSince(fork.created_at, now), unique: false, neverPushed: true,
      ahead: 0, behind: null, lastCommit: null, fingerprint: null, cmp: null,
    };
  }

  /** Forks with their own commits first, best ranked first; untouched copies after, newest first. */
  function byRank(a, b) {
    if (a.unique !== b.unique) return a.unique ? -1 : 1;
    if (a.unique) return a.tier - b.tier || a.daysIdle - b.daysIdle;
    return a.neverPushed - b.neverPushed || a.daysIdle - b.daysIdle;
  }

  const visibleRows = (rows, showUntouched) => (showUntouched ? rows : rows.filter((r) => r.unique));

  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  /** "12 Nov 2026 (23 days ago)" */
  function dateAndAge(iso, now = Date.now()) {
    if (!iso) return "unknown";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "unknown";
    const days = daysSince(iso, now);
    const age = days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
    return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} (${age})`;
  }

  /** The short facts line shown under each fork's name. `upstreamLicence` is the original's, to flag a fork that changed it. */
  function facts(row, now = Date.now(), upstreamLicence = null) {
    const stars = `${row.fork.stargazers_count} star${row.fork.stargazers_count === 1 ? "" : "s"}`;
    const lic = licenceNote(row.fork.licence || "none", upstreamLicence).text;
    if (row.neverPushed) return [stars, `untouched copy, made ${dateAndAge(row.fork.created_at, now)}`, lic];
    return [
      stars,
      `last commit ${dateAndAge(row.lastCommit, now)}`,
      `${row.ahead} ahead, ${row.behind} behind the original`,
      row.unique ? `${row.ahead} commit${row.ahead === 1 ? "" : "s"} of its own` : "no commits of its own",
      lic,
    ];
  }

  function summary({ checked, total, listed, unique, untouched, neverPushed, notChecked, showUntouched }) {
    const parts = [`Checked ${checked} of ${total} recently changed fork${total === 1 ? "" : "s"} (${listed} listed by GitHub).`];
    parts.push(`${unique} ha${unique === 1 ? "s" : "ve"} commits of their own.`);
    const copies = untouched + neverPushed;
    if (copies) parts.push(`${copies} untouched cop${copies === 1 ? "y is" : "ies are"} ${showUntouched ? "shown" : "hidden"}.`);
    if (notChecked) parts.push(`${notChecked} older ones were not checked, to save requests.`);
    return parts.join(" ");
  }

  /**
   * Loads, compares and scans the most recently active forks.
   * Calls onRows(rows, counts) as results arrive and onStatus(text, isError) for messages. Resolves with the final counts.
   */
  async function loadForks({ site, owner, repo, R, onRows, onStatus, limit = LIMIT_NO_TOKEN, refresh = false, now = Date.now() }) {
    const info = await ask(site, `/repos/${owner}/${repo}`, { refresh });
    if (!info.ok) return void onStatus(info.error, true);
    const base = info.data.default_branch;
    const list = await ask(site, `/repos/${owner}/${repo}/forks?sort=stargazers&per_page=100`, { refresh });
    if (!list.ok) return void onStatus(list.error, true);
    const all = Array.isArray(list.data) ? list.data : [];
    if (!all.length) return void onStatus("This repository has no forks yet.");
    const pushed = all.filter((f) => new Date(f.pushed_at) > new Date(f.created_at))
      .sort((a, b) => new Date(b.pushed_at) - new Date(a.pushed_at));
    const toCheck = pushed.slice(0, limit);
    const rows = all.filter((f) => !(new Date(f.pushed_at) > new Date(f.created_at))).map((f) => neverPushedRow(f, now));
    const counts = { checked: 0, total: pushed.length, listed: all.length, unique: 0, untouched: 0, neverPushed: rows.length,
      notChecked: pushed.length - toCheck.length, oldest: info.age || 0, upstreamLicence: licenceOf(info.data) };
    const report = () => { rows.sort(byRank); onRows(rows, { ...counts }); };
    report();
    const queue = [...toCheck];
    const worker = async () => {
      while (queue.length) {
        const f = queue.shift();
        const c = await ask(site, `/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${f.owner.login}:${encodeURIComponent(f.default_branch)}`, { refresh });
        counts.checked++;
        if (!c.ok) { onStatus(c.error, true); if (c.rateLimited) queue.length = 0; continue; }
        counts.oldest = Math.max(counts.oldest, c.age || 0);
        const row = makeRow(R, f, c.data, now);
        if (row.unique) counts.unique++; else counts.untouched++;
        rows.push(row);
        report();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return counts;
  }

  // ------------------------------------------------------------ the page panel's state rules

  const PANEL_STATES = ["open", "rolled", "minimized"];
  /** With "open by itself" off, the panel always starts as the small icon. With it on, it comes back as the user left it on this site. */
  const initialPanelState = (autoOpen, remembered) => (!autoOpen ? "minimized" : PANEL_STATES.includes(remembered) ? remembered : "open");

  /**
   * Whether the panel may scan now. A click (explicit) always may, unless the site needs a token first.
   * An automatic scan (page load, or moving to another repo) holds back when GitHub's allowance is nearly used.
   */
  function scanDecision({ explicit, needsToken, hasToken, rate, cachedFresh }) {
    if (needsToken) return { scan: false, reason: "token" };
    if (explicit || !rate || cachedFresh) return { scan: true }; // remembered answers cost nothing
    const keep = hasToken ? 60 : 30; // leave room for scans the user asks for
    return rate.remaining >= keep ? { scan: true } : { scan: false, reason: "budget" };
  }

  root.ForkScoutCore = { ask, daysSince, lastCommitDate, licenceOf, licenceNote, makeRow, neverPushedRow, byRank, visibleRows, dateAndAge, facts, summary,
    loadForks, LIMIT_NO_TOKEN, LIMIT_WITH_TOKEN, PANEL_STATES, initialPanelState, scanDecision };
  if (typeof module !== "undefined" && module.exports) module.exports = root.ForkScoutCore;
})(typeof self !== "undefined" ? self : this);
