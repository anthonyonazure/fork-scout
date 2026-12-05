/* The only part of the extension that talks to the network or holds keys.
 * - Each site (github.com, or an enterprise site added in Settings) has its own API address and its own tokens.
 *   A request from a GitHub page is routed to the site that page is on; the page cannot name another site.
 *   Only the extension's own pages may name a site, and only one from the stored list.
 * - GitHub reads are limited to the address shapes in policy.js, and answers are remembered (cache.js) to save requests.
 * - The one GitHub write (forking), the AI call and anything that uses a write token are accepted only from this
 *   extension's own pages, never from a GitHub page.
 * - Keys never leave this file: pages ask for an action and get a result back. */
importScripts("scanlib.js", "policy.js", "review.js", "hosts.js", "cache.js", "watch.js");

const Scan = self.ForkScoutScan;
const Policy = self.ForkScoutPolicy;
const Review = self.ForkScoutReview;
const Hosts = self.ForkScoutHosts;
const Cache = self.ForkScoutCache;
const Watch = self.ForkScoutWatch;
const CONTENT_JS = ["scanlib.js", "hosts.js", "core.js", "content.js"];
const AI_PREVIEW_MS = 30 * 60 * 1000;

// Pages on GitHub talk to this worker only; keep stored tokens and cached answers out of reach of the page-side script.
// Session storage is already limited this way. Where the browser allows it for local storage too, do the same.
for (const area of [chrome.storage.session, chrome.storage.local]) {
  try { Promise.resolve(area.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })).catch(() => {}); } catch (e) { /* not supported here */ }
}

let rulesPromise = null;
const rulesJson = () => (rulesPromise ||= fetch(chrome.runtime.getURL("rules.json")).then((r) => r.json()));
const rules = async () => Scan.prepare(await rulesJson());

// ---------------------------------------------------------------- settings

async function getSites() {
  const { sites } = await chrome.storage.local.get("sites");
  return Hosts.normalizeSites(sites);
}

async function getTokens(siteId) {
  const { tokens } = await chrome.storage.local.get("tokens");
  const t = (tokens && typeof tokens === "object" && tokens[siteId]) || {};
  return { read: typeof t.read === "string" ? t.read : "", write: typeof t.write === "string" ? t.write : "" };
}

// ---------------------------------------------------------------- remembered answers (session storage: memory only)

let cacheIndex = null;
async function index() {
  if (!cacheIndex) cacheIndex = (await chrome.storage.session.get("c:index"))["c:index"] || {};
  return cacheIndex;
}

async function cacheRead(key) {
  const idx = await index();
  if (!idx[key]) return null;
  const entry = (await chrome.storage.session.get(key))[key];
  if (!entry) { delete idx[key]; return null; }
  return entry;
}

async function cacheWrite(key, entry, size) {
  const idx = await index();
  idx[key] = { t: entry.t, n: size };
  const drop = Cache.evict(idx);
  for (const k of drop) delete idx[k];
  try {
    if (drop.length) await chrome.storage.session.remove(drop);
    await chrome.storage.session.set({ [key]: entry, "c:index": idx });
  } catch (e) {
    await clearCache(); // over quota or similar: start again rather than fail the request
  }
}

/**
 * Labels a remembered answer with a short fingerprint of the token that read it (never the token itself), so an answer
 * read with one token is never handed out under another, and changing a token needs no cache clearing.
 */
function tokenTag(token) {
  if (!token) return "#anon";
  let h = 2166136261;
  for (const ch of token) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return `#${h.toString(16)}`;
}

async function clearCache() {
  const idx = await index();
  const keys = Object.keys(idx);
  cacheIndex = {};
  try { await chrome.storage.session.remove([...keys, "c:index"]); } catch (e) { /* nothing to clear */ }
}

// ---------------------------------------------------------------- GitHub requests

async function noteRate(site, res) {
  const remaining = res.headers.get("x-ratelimit-remaining");
  if (remaining == null) return;
  const resource = res.headers.get("x-ratelimit-resource") || "core";
  const info = { remaining: Number(remaining), limit: Number(res.headers.get("x-ratelimit-limit")) || null,
    reset: Number(res.headers.get("x-ratelimit-reset")) * 1000 || null, t: Date.now() };
  await chrome.storage.session.set({ [`rate:${site.id}:${resource}`]: info });
}

async function rateInfo(site, resource = "core") {
  const key = `rate:${site.id}:${resource}`;
  const info = (await chrome.storage.session.get(key))[key];
  if (!info || (info.reset && info.reset < Date.now())) return null; // the allowance has been refilled since
  return info;
}

const tokenAdvice = (site) => `Add a read-only token for ${site.id} in the fork-scout settings to raise the limit.`;

async function github(site, path, { method = "GET", body, write = false, refresh = false, cache = true, etag = null } = {}) {
  const tokens = await getTokens(site.id);
  const token = write ? tokens.write : tokens.read;
  if (write && !token) return { ok: false, error: `Add a token that can create forks on ${site.id} in the fork-scout settings first.` };
  const useCache = method === "GET" && cache && !write;
  const key = Cache.keyFor(site.id, path) + tokenTag(token);
  const entry = useCache ? await cacheRead(key) : null;
  const decision = Cache.decide(entry, Date.now(), { refresh });
  if (decision === "fresh") return { ok: true, data: entry.d, cached: true, age: Date.now() - entry.t };

  const headers = { Accept: Policy.acceptFor(path) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers["Content-Type"] = "application/json";
  if (decision === "revalidate") headers["If-None-Match"] = entry.etag;
  else if (etag && !useCache) headers["If-None-Match"] = etag;
  let res;
  try {
    res = await fetch(`${site.api}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
  } catch (e) {
    return { ok: false, error: `Could not reach ${site.id}. Check your connection.` };
  }
  await noteRate(site, res);
  const remaining = res.headers.get("x-ratelimit-remaining");
  if (res.status === 304 && !entry) return { ok: true, notModified: true, remaining };
  if (res.status === 304 && entry) {
    entry.t = Date.now();
    const known = (await index())[key];
    await cacheWrite(key, entry, known ? known.n : JSON.stringify(entry.d).length);
    return { ok: true, data: entry.d, cached: true, age: 0, remaining };
  }
  if ((res.status === 403 || res.status === 429) && remaining === "0") {
    const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
    const mins = reset ? Math.max(1, Math.ceil((reset - Date.now()) / 60000)) : null;
    return { ok: false, rateLimited: true,
      error: `${site.id}'s hourly request limit is used up${mins ? `; it resets in about ${mins} minutes` : ""}. ${token ? "" : tokenAdvice(site)}`.trim() };
  }
  if (res.status === 403 || res.status === 429) {
    if (res.headers.get("retry-after")) return { ok: false, rateLimited: true, error: `${site.id} asked fork-scout to slow down. Try again in a minute.` };
  }
  if (res.status === 401) {
    return { ok: false, error: token ? `${site.id} rejected the token. Check it in the fork-scout settings.`
      : `${site.id} needs a token before it will answer. Add a read-only token for it in the fork-scout settings.` };
  }
  if (res.status === 404) return { ok: false, notFound: true, error: `${site.id} could not find that (or it is private and the token cannot see it).` };
  if (res.status === 422) {
    const why = await res.json().then((j) => (j && j.message) || "", () => "");
    return { ok: false, error: `${site.id} could not run that request${why ? `: ${String(why).slice(0, 200)}` : "."}` };
  }
  if (!res.ok) return { ok: false, error: `${site.id} answered ${res.status}.` };
  let data;
  try { data = await res.json(); } catch (e) { return { ok: false, error: `${site.id} sent an answer fork-scout could not read.` }; }
  // Pages get the same trimmed comparison whether it came from GitHub or from memory.
  if (useCache && Cache.isComparePath(path)) data = Cache.slimCompare(data);
  if (useCache) {
    const size = JSON.stringify(data).length;
    if (Cache.storable(size)) await cacheWrite(key, { t: Date.now(), etag: res.headers.get("etag"), d: data }, size);
  }
  return { ok: true, data, remaining, cached: false, age: 0, etag: res.headers.get("etag") };
}

// ---------------------------------------------------------------- AI review (optional)

async function aiPreview(msg, site) {
  if (!site.aiAllowed) return { ok: false, error: `AI review is turned off for ${site.id} in Settings, so code from this site is never sent to Anthropic.` };
  const { anthropicKey, aiModel } = await chrome.storage.local.get(["anthropicKey", "aiModel"]);
  if (!anthropicKey) return { ok: false, error: "No AI key is set. Add one in the extension settings." };
  if (typeof msg.fork !== "string" || !msg.cmp || !msg.scan) return { ok: false, error: "Nothing to review." };
  const model = Policy.modelOrDefault(aiModel);
  const built = Review.buildReviewInput({ forkName: msg.fork, upstream: msg.upstream, cmp: msg.cmp, scan: msg.scan });
  const fallback = Policy.MODELS.find((m) => m.id === model).fallback;
  const body = Review.buildRequestBody({ model, text: built.text, fallback });
  const nonce = crypto.randomUUID();
  // Stored as is; "ai-review" sends exactly this object, so the preview is what goes out.
  await chrome.storage.session.set({ [`ai:${site.id}:${msg.fork}`]: { nonce, body, truncated: built.truncated, fingerprint: msg.fingerprint, t: Date.now() } });
  return { ok: true, previewId: nonce, endpoint: Policy.AI_ENDPOINT, model, system: body.system, text: body.messages[0].content,
    chars: JSON.stringify(body).length, truncated: built.truncated, site: site.id };
}

async function aiReview(msg, site) {
  const slot = `ai:${site.id}:${msg.fork}`;
  const stored = (await chrome.storage.session.get(slot))[slot];
  if (!stored || stored.nonce !== msg.previewId || Date.now() - stored.t > AI_PREVIEW_MS) {
    return { ok: false, error: "That preview has expired. Open the AI review again to see what will be sent." };
  }
  await chrome.storage.session.remove(slot);
  if (!site.aiAllowed) return { ok: false, error: `AI review is turned off for ${site.id} in Settings.` };
  const { anthropicKey } = await chrome.storage.local.get("anthropicKey");
  if (!anthropicKey) return { ok: false, error: "No AI key is set. Add one in the extension settings." };
  // The API treats any request from a browser extension as a browser request and refuses it without the last header.
  // The key is the user's own, stored only in this browser, which is the case the header exists to acknowledge.
  const headers = {
    "content-type": "application/json", "x-api-key": anthropicKey, "anthropic-version": "2023-06-01",
    "anthropic-dangerous-direct-browser-access": "true",
  };
  // A safety filter can decline security work. Where the platform supports it, let it retry on a recommended model.
  if (stored.body.fallbacks) headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
  let res;
  try {
    res = await fetch(Policy.AI_ENDPOINT, { method: "POST", headers, body: JSON.stringify(stored.body) });
  } catch (e) {
    return { ok: false, error: "Could not reach the AI service. Check your connection." };
  }
  if (res.status === 401 || res.status === 403) {
    const why = await res.json().then((j) => (j && j.error && j.error.message) || "", () => "");
    return { ok: false, error: `The AI service refused the request (${res.status}). ${String(why).slice(0, 200)} Check the key in the extension settings.`.replace("  ", " ") };
  }
  if (res.status === 429) return { ok: false, error: "The AI service is rate limiting this key. Try again in a minute." };
  if (!res.ok) return { ok: false, error: `The AI service answered ${res.status}.` };
  const data = await res.json();
  if (data.stop_reason === "refusal") return { ok: false, error: "The AI declined to review this code (its safety filter). Treat this fork as having no AI review." };
  if (data.stop_reason === "max_tokens") return { ok: false, error: "The AI ran out of room before finishing. Try again." };
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  const parsed = Review.parseReview(text, stored.truncated);
  if (!parsed.ok) return parsed;
  return { ok: true, review: { ...parsed.review, fingerprint: stored.fingerprint, model: data.model || stored.body.model } };
}

// ---------------------------------------------------------------- forking (the one write)

/** Re-checks everything fresh, then forks. The page's own view is only used to detect that the fork has moved. */
async function forkCreate(msg, site) {
  if (!Hosts.isRepoName(msg.fork)) return { ok: false, error: "Not a repository name." };
  const R = await rules();
  const info = await github(site, `/repos/${msg.fork}`, { cache: false });
  if (!info.ok) return info;
  const upstream = info.data.parent && info.data.parent.full_name;
  if (!upstream) return { ok: false, error: "That repository is not a fork of anything, so there is nothing to compare." };
  const up = await github(site, `/repos/${upstream}`, { cache: false });
  if (!up.ok) return up;
  const branch = info.data.default_branch;
  const cmp = await github(site, `/repos/${upstream}/compare/${encodeURIComponent(up.data.default_branch)}...${info.data.owner.login}:${encodeURIComponent(branch)}`, { cache: false });
  if (!cmp.ok) return cmp;
  const scan = Scan.scanCompare(R, cmp.data.files || []);
  const verdict = Scan.gate({
    scan, ai: msg.ai || null, shownFingerprint: msg.shownFingerprint, nowFingerprint: Scan.fingerprint(cmp.data), accept: msg.accept === true,
  });
  if (!verdict.ok) return { ok: false, error: verdict.reason, needsAccept: !!verdict.needsAccept };
  const path = `/repos/${msg.fork}/forks`;
  if (!Policy.isForkPath(path)) return { ok: false, error: "That request is not allowed." };
  const made = await github(site, path, { method: "POST", body: { default_branch_only: true }, write: true });
  if (!made.ok) return made;
  const url = Hosts.repoUrl(site, made.data.full_name);
  return { ok: true, url, name: made.data.full_name };
}

// ---------------------------------------------------------------- the panel on enterprise sites

/** Registers the page panel on every enterprise site whose permission the user granted. */
async function syncContentScripts() {
  const sites = (await getSites()).filter((s) => s.id !== Hosts.GITHUB_ID);
  const ours = (await chrome.scripting.getRegisteredContentScripts()).filter((s) => s.id.startsWith("site:"));
  if (ours.length) await chrome.scripting.unregisterContentScripts({ ids: ours.map((s) => s.id) });
  const add = [];
  for (const s of sites) {
    if (await chrome.permissions.contains({ origins: Hosts.permissionOrigins(s) })) {
      add.push({ id: `site:${s.id}`, matches: [`${s.web}/*`], js: CONTENT_JS, runAt: "document_idle" });
    }
  }
  if (add.length) await chrome.scripting.registerContentScripts(add);
}

/**
 * Copies tokens saved by version 0.2 (one GitHub token of each kind) into the per-site layout, once.
 * The old keys are kept, and Settings keeps them equal to github.com's tokens, so going back to 0.2 still works.
 * Runs only while github.com has no per-site entry yet, so a token removed later never comes back.
 */
async function migrate() {
  const s = await chrome.storage.local.get(["githubToken", "githubWriteToken", "tokens", "sites"]);
  const tokens = s.tokens && typeof s.tokens === "object" ? s.tokens : {};
  if ((s.githubToken || s.githubWriteToken) && !tokens[Hosts.GITHUB_ID]) {
    tokens[Hosts.GITHUB_ID] = { read: s.githubToken || "", write: s.githubWriteToken || "" };
    await chrome.storage.local.set({ tokens });
  }
  if (!Array.isArray(s.sites)) await chrome.storage.local.set({ sites: [Hosts.GITHUB] });
}

// ---------------------------------------------------------------- release alerts

let watchLock = Promise.resolve();
/** Runs a change to the watch list one at a time, so a background check and a click cannot overwrite each other. */
function withWatches(fn) {
  const run = watchLock.then(async () => {
    const { watches } = await chrome.storage.local.get("watches");
    const out = await fn(Array.isArray(watches) ? watches : []);
    if (out && Array.isArray(out.list)) {
      await chrome.storage.local.set({ watches: out.list });
      await updateBadge(out.list);
    }
    return out;
  });
  watchLock = run.catch(() => {});
  return run;
}

async function updateBadge(list) {
  const n = Watch.unseenCount(list);
  await chrome.action.setBadgeText({ text: n ? String(n) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#fbbf24" });
  if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: "#0f172a" });
  await chrome.action.setTitle({ title: n ? `fork-scout: ${n} new release${n === 1 ? "" : "s"} in projects you watch` : "fork-scout: open results for this repo" });
}

/** One polite check of one watched original, in the shape Watch.applyCheck takes. */
async function checkRelease(watch, sites) {
  const site = Hosts.findById(sites, watch.site);
  if (!site) return { kind: "error", error: `${watch.site} is no longer one of your sites.` };
  const path = `/repos/${watch.upstream}/releases/latest`;
  if (!Policy.isReleasePath(path)) return { kind: "error", error: "Not a repository name." };
  const r = await github(site, path, { cache: false, etag: watch.etag });
  if (r.ok && r.notModified) return { kind: "unchanged" };
  if (!r.ok) return r.notFound ? { kind: "none" } : { kind: "error", error: r.error };
  return Watch.readRelease(r.data, site.web, r.etag || null);
}

/** Checks every watch (or only one) and raises the badge and notifications for new releases. */
async function checkWatches(only = null) {
  const sites = await getSites();
  return withWatches(async (list) => {
    const fresh = [];
    const news = [];
    for (const w of list) {
      if (only && !(w.site === only.site && w.repo === only.repo)) { fresh.push(w); continue; }
      const { watch, isNew } = Watch.applyCheck(w, await checkRelease(w, sites));
      fresh.push(watch);
      if (isNew) news.push(watch);
    }
    const { notifyReleases } = await chrome.storage.local.get("notifyReleases");
    if (notifyReleases !== false && chrome.notifications) {
      for (const w of news) {
        chrome.notifications.create(`release|${w.site}|${w.repo}`, {
          type: "basic", iconUrl: chrome.runtime.getURL("icons/icon-128.png"), title: `New release: ${w.upstream}`,
          message: `${w.lastName} is out. You watch ${w.repo}${w.repo === w.upstream ? "" : ", which was forked from it"}.`, priority: 0,
        });
      }
    }
    return { ok: true, list: fresh, news: news.length };
  });
}

async function ensureAlarm() {
  if (!(await chrome.alarms.get("release-check"))) {
    await chrome.alarms.create("release-check", { delayInMinutes: 1, periodInMinutes: Watch.CHECK_EVERY_MINUTES });
  }
}

async function startUp() {
  await ensureAlarm();
  const { watches } = await chrome.storage.local.get("watches");
  await updateBadge(Array.isArray(watches) ? watches : []);
}

// ---------------------------------------------------------------- messages

const fromOwnPage = (sender) => !!sender.url && sender.url.startsWith(chrome.runtime.getURL(""));

async function siteFor(msg, sender, own) {
  const sites = await getSites();
  if (own) return Hosts.findById(sites, typeof msg.site === "string" ? msg.site : Hosts.GITHUB_ID);
  let origin = sender.origin;
  if (!origin && sender.url) { try { origin = new URL(sender.url).origin; } catch (e) { origin = null; } }
  return Hosts.findByOrigin(sites, origin);
}

async function openPage(file, params) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => typeof v === "string" && v)).toString();
  await chrome.tabs.create({ url: chrome.runtime.getURL(q ? `${file}?${q}` : file) });
  return { ok: true };
}
const repoParam = (v) => (Hosts.isRepoName(v) ? v : "");

const handlers = {
  async "github-get"(msg, { site, own }) {
    const allowed = own ? Policy.isAllowedOwnPageGet(msg.path) : Policy.isAllowedGet(msg.path);
    return allowed ? github(site, msg.path, { refresh: msg.refresh === true }) : { ok: false, error: "That request is not allowed." };
  },
  async "rules"() {
    return { ok: true, rules: await rulesJson() };
  },
  async "panel-config"(msg, { site }) {
    const tokens = await getTokens(site.id);
    const needsToken = site.id !== Hosts.GITHUB_ID && !tokens.read; // enterprise sites refuse anonymous requests
    // Whether this repo's first answers are still remembered, so a scan now would cost (almost) nothing.
    let cachedFresh = false;
    if (Hosts.isRepoName(msg.repo)) {
      const suffix = tokenTag(tokens.read);
      const entries = await Promise.all([`/repos/${msg.repo}`, `/repos/${msg.repo}/forks?sort=stargazers&per_page=100`]
        .map((p) => cacheRead(Cache.keyFor(site.id, p) + suffix)));
      cachedFresh = entries.every((e) => Cache.decide(e, Date.now()) === "fresh");
    }
    return { ok: true, site: site.id, autoOpen: site.autoOpen, hasToken: !!tokens.read, needsToken, rate: await rateInfo(site), cachedFresh };
  },
  async "open-results"(msg, { site }) { return openPage("results.html", { site: site.id, repo: repoParam(msg.repo) }); },
  async "open-search"(msg, { site }) { return openPage("search.html", { site: site.id, forksOf: repoParam(msg.repo) }); },
  async "open-options"() { await chrome.runtime.openOptionsPage(); return { ok: true }; },
  // The panel's look (open, rolled up or minimized; untouched copies shown or hidden), remembered per site.
  async "ui-get"(msg, { site }) {
    const key = `ui:${site.id}`;
    const v = (await chrome.storage.local.get(key))[key] || {};
    return { ok: true, state: typeof v.state === "string" ? v.state : null, showUntouched: v.showUntouched === true };
  },
  async "ui-set"(msg, { site }) {
    const key = `ui:${site.id}`;
    const v = (await chrome.storage.local.get(key))[key] || {};
    if (["open", "rolled", "minimized"].includes(msg.state)) v.state = msg.state;
    if (typeof msg.showUntouched === "boolean") v.showUntouched = msg.showUntouched;
    await chrome.storage.local.set({ [key]: v });
    return { ok: true };
  },
  async "capabilities"(msg, { site }) {
    const s = await chrome.storage.local.get(["anthropicKey", "aiModel"]);
    const tokens = await getTokens(site.id);
    const sites = await getSites();
    return { ok: true, site: site.id, api: site.api, web: site.web, sites: sites.map((x) => ({ id: x.id, web: x.web })),
      canFork: !!tokens.write, hasToken: !!tokens.read, aiKey: !!s.anthropicKey, aiAllowed: site.aiAllowed,
      aiOn: !!s.anthropicKey && site.aiAllowed, model: Policy.modelOrDefault(s.aiModel),
      rate: await rateInfo(site), searchRate: await rateInfo(site, "search") };
  },
  async "whoami"(msg, { site }) {
    const r = await github(site, "/user", { write: true, cache: false });
    return r.ok ? { ok: true, login: r.data.login } : r;
  },
  async "watch-list"() {
    const { watches, notifyReleases } = await chrome.storage.local.get(["watches", "notifyReleases"]);
    return { ok: true, watches: Array.isArray(watches) ? watches : [], notify: notifyReleases !== false };
  },
  async "watch-add"(msg, { site }) {
    const repo = repoParam(msg.repo);
    if (!repo) return { ok: false, error: "Not a repository name." };
    const info = await github(site, `/repos/${repo}`, { cache: false });
    if (!info.ok) return info;
    const upstream = (info.data.parent && info.data.parent.full_name) || info.data.full_name;
    const out = await withWatches(async (list) => Watch.addWatch(list, { site: site.id, repo: info.data.full_name, upstream }));
    if (!out.ok) return out;
    await checkWatches({ site: site.id, repo: info.data.full_name });
    await ensureAlarm();
    return { ok: true, upstream };
  },
  async "watch-remove"(msg, { site }) {
    return withWatches(async (list) => ({ ok: true, list: Watch.removeWatch(list, site.id, msg.repo) }));
  },
  async "watch-seen"(msg, { site }) {
    return withWatches(async (list) => ({ ok: true, list: Watch.markSeen(list, msg.all ? null : site.id, msg.repo) }));
  },
  async "watch-check"() {
    const out = await checkWatches();
    return { ok: true, news: out.news };
  },
  async "watch-notify"(msg) {
    await chrome.storage.local.set({ notifyReleases: msg.on === true });
    return { ok: true };
  },
  "ai-preview": (msg, { site }) => aiPreview(msg, site),
  "ai-review": (msg, { site }) => aiReview(msg, site),
  "fork-create": (msg, { site }) => forkCreate(msg, site),
  async "settings-changed"() {
    // No need to forget remembered answers: each is labelled with the token that read it (see tokenTag).
    await syncContentScripts();
    return { ok: true };
  },
};
const OWN_PAGE_ONLY = new Set(["capabilities", "whoami", "ai-preview", "ai-review", "fork-create", "settings-changed",
  "watch-list", "watch-add", "watch-remove", "watch-seen", "watch-check", "watch-notify"]);
const NO_SITE_NEEDED = new Set(["rules", "open-options", "settings-changed", "watch-list", "watch-check", "watch-notify"]);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || sender.id !== chrome.runtime.id || !Object.hasOwn(handlers, msg.type)) return false;
  const own = fromOwnPage(sender);
  if (OWN_PAGE_ONLY.has(msg.type) && !own) {
    sendResponse({ ok: false, error: "Not allowed from this page." });
    return false;
  }
  (async () => {
    const site = await siteFor(msg, sender, own);
    if (!site && !NO_SITE_NEEDED.has(msg.type)) return { ok: false, error: "This site is not set up in fork-scout. Add it in Settings." };
    return handlers[msg.type](msg, { site, own, sender });
  })().then(sendResponse, () => sendResponse({ ok: false, error: "Something went wrong." }));
  return true;
});

chrome.action.onClicked.addListener(async (tab) => {
  const sites = await getSites();
  let site = null;
  let repo = "";
  try {
    const u = new URL(tab.url || "");
    site = Hosts.findByOrigin(sites, u.origin);
    const r = site && Hosts.repoFromPath(u.pathname);
    if (r) repo = `${r.owner}/${r.repo}`;
  } catch (e) { /* not a web page */ }
  await openPage("results.html", { site: site ? site.id : "", repo });
});

chrome.runtime.onInstalled.addListener(() => { migrate().then(syncContentScripts).then(startUp).catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { syncContentScripts().then(startUp).catch(() => {}); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "release-check") checkWatches().catch(() => {}); });
if (chrome.notifications) {
  chrome.notifications.onClicked.addListener(async (id) => {
    const [kind, siteId, repo] = id.split("|");
    if (kind !== "release") return;
    const { watches } = await chrome.storage.local.get("watches");
    const w = (Array.isArray(watches) ? watches : []).find((x) => x.site === siteId && x.repo === repo);
    await withWatches(async (list) => ({ ok: true, list: Watch.markSeen(list, siteId, repo) }));
    if (w && w.lastUrl) await chrome.tabs.create({ url: w.lastUrl });
    else await openPage("results.html", { site: siteId, repo });
    chrome.notifications.clear(id);
  });
}
chrome.permissions.onAdded.addListener(() => { syncContentScripts().catch(() => {}); });
chrome.permissions.onRemoved.addListener(() => { syncContentScripts().catch(() => {}); });
