/* The only part of the extension that talks to the network or holds keys.
 * - Each site (github.com, or an enterprise site added in Settings) has its own API address and its own tokens.
 *   A request from a GitHub page is routed to the site that page is on; the page cannot name another site.
 *   Only the extension's own pages may name a site, and only one from the stored list.
 * - GitHub reads are limited to the address shapes in policy.js, and answers are remembered (cache.js) to save requests.
 * - The one GitHub write (forking), the AI call and anything that uses a write token are accepted only from this
 *   extension's own pages, never from a GitHub page.
 * - Keys never leave this file: pages ask for an action and get a result back. */
importScripts("scanlib.js", "policy.js", "review.js", "hosts.js", "cache.js", "watch.js", "synclib.js");

const Scan = self.ForkScoutScan;
const Policy = self.ForkScoutPolicy;
const Review = self.ForkScoutReview;
const Hosts = self.ForkScoutHosts;
const Cache = self.ForkScoutCache;
const Watch = self.ForkScoutWatch;
const Sync = self.ForkScoutSync;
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
  const str = (v) => (typeof v === "string" ? v : "");
  // read: reading; write: creating forks; sync: keeping the user's own forks up to date (workflow, runs, pull requests).
  return { read: str(t.read), write: str(t.write), sync: str(t.sync) };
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

async function github(site, path, { method = "GET", body, write = false, auth = write ? "write" : "read", refresh = false, cache = true, etag = null } = {}) {
  const tokens = await getTokens(site.id);
  const token = tokens[auth] || "";
  if (auth === "write" && !token) return { ok: false, error: `Add a token that can create forks on ${site.id} in the fork-scout settings first.` };
  if (auth === "sync" && !token) return { ok: false, error: `Add a token for keeping your forks up to date on ${site.id} in the fork-scout settings first.` };
  const useCache = method === "GET" && cache && auth === "read";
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
  if (res.status === 403 && method !== "GET") {
    const why = await res.json().then((j) => (j && j.message) || "", () => "");
    return { ok: false, error: `${site.id} refused the change (403). The token may not have the permission it needs.${why ? ` GitHub said: ${String(why).slice(0, 200)}` : ""}` };
  }
  if (!res.ok) return { ok: false, error: `${site.id} answered ${res.status}.` };
  if (res.status === 204) return { ok: true, data: null, remaining };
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

// ---------------------------------------------------------------- keeping a fork up to date (phase 2: sync)
// The git work happens in a GitHub Actions workflow in the user's own fork. This part reads the fork's state, and makes
// the few changes the page asks for: each one is built here as a plan, shown in full, stored, and sent unchanged only
// after the user confirms it. Every request it sends is one of the shapes in policy.js, with the sync token.

const PLAN_MS = 15 * 60 * 1000;
const SYNC_BRANCH_RE = /^fork-scout\/sync-[\w.-]{1,100}$/;
let workflowTextPromise = null;
const workflowText = () => (workflowTextPromise ||= Promise.all(["workflows/fork-scout-sync.yml", "workflows/sync.sh"]
  .map((f) => fetch(chrome.runtime.getURL(f)).then((r) => r.text()))).then(([template, script]) => Sync.buildWorkflow(template, script)));

/** One read for the sync page, always fresh, with the sync token when there is one. */
async function syncGet(site, path, auth) {
  if (!Policy.isAllowedOwnPageGet(path) && !Policy.isSyncRead(path)) return { ok: false, error: "That request is not allowed." };
  return github(site, path, { auth, cache: false });
}

/** Everything the "keep up to date" card shows about one of the user's forks. */
async function syncStatus(msg, site) {
  if (!Hosts.isRepoName(msg.repo)) return { ok: false, error: "Type your fork like owner/name." };
  const tokens = await getTokens(site.id);
  const auth = tokens.sync ? "sync" : "read";
  const info = await syncGet(site, `/repos/${msg.repo}`, auth);
  if (!info.ok) return info;
  const d = info.data;
  const repo = d.full_name;
  const out = { ok: true, site: site.id, web: site.web, repo, private: !!d.private, isFork: !!d.parent, defaultBranch: d.default_branch,
    hasSyncToken: !!tokens.sync, canPush: !!tokens.sync && !!(d.permissions && (d.permissions.push || d.permissions.admin)) };
  out.branch = typeof msg.branch === "string" && msg.branch && /^[\w./-]{1,200}$/.test(msg.branch) ? msg.branch : d.default_branch;
  let upstream = d.parent && d.parent.full_name;
  if (!upstream && tokens.sync) {
    const v = await syncGet(site, `/repos/${repo}/actions/variables/FORK_SCOUT_UPSTREAM`, "sync");
    if (v.ok && Hosts.isRepoName(v.data && v.data.value)) { upstream = v.data.value; out.upstreamFromVariable = true; }
  }
  out.upstream = upstream || null;

  // The installed workflow, its state, the daily switch and the latest run.
  const file = await syncGet(site, `/repos/${repo}/contents/${Sync.WORKFLOW_PATH}`, auth);
  if (file.ok && file.data && file.data.content) {
    const text = Sync.fromBase64(file.data.content);
    const version = Sync.workflowVersion(text);
    out.workflow = { installed: true, ours: version !== null, version, current: version === Sync.VERSION && text === (await workflowText()), sha: file.data.sha };
  } else out.workflow = { installed: false, ours: false, version: null, current: false, sha: null };
  if (out.workflow.ours) {
    const wf = await syncGet(site, `/repos/${repo}/actions/workflows/${Sync.WORKFLOW_FILE}`, auth);
    out.workflow.state = wf.ok ? wf.data.state : null;
    const runs = await syncGet(site, `/repos/${repo}/actions/workflows/${Sync.WORKFLOW_FILE}/runs?per_page=5`, auth);
    const list = runs.ok && runs.data ? runs.data.workflow_runs || [] : [];
    const last = list.find((r) => r.status === "completed");
    out.lastRun = last ? await runResult(site, repo, last, auth) : null;
    out.runningNow = list.some((r) => r.status !== "completed");
  }
  if (tokens.sync) {
    const v = await syncGet(site, `/repos/${repo}/actions/variables/${Sync.AUTO_VARIABLE}`, "sync");
    out.auto = v.ok ? (v.data && v.data.value) === "true" : v.notFound ? false : null;
    out.autoExists = v.ok;
  } else out.auto = null;

  if (!upstream) return out;
  // The original's newest release, how far this branch is from it, and a scan of what the release changed.
  const rel = await syncGet(site, `/repos/${upstream}/releases/latest`, auth);
  if (!rel.ok) { out.release = null; out.releaseError = rel.notFound ? "The original project has not published a release yet." : rel.error; return out; }
  const tag = String(rel.data.tag_name || "");
  out.release = { tag: tag.slice(0, 100), name: String(rel.data.name || tag).slice(0, 120), published: rel.data.published_at || null,
    url: typeof rel.data.html_url === "string" && rel.data.html_url.startsWith(`${site.web}/`) ? rel.data.html_url : "" };
  if (!/^[\w./+-]{1,100}$/.test(tag)) return out;
  const owner = repo.split("/")[0];
  const cmp = await syncGet(site, `/repos/${upstream}/compare/${encodeURIComponent(tag)}...${owner}:${encodeURIComponent(out.branch)}`, auth);
  if (cmp.ok) {
    out.ahead = cmp.data.ahead_by;
    out.behind = cmp.data.behind_by;
    out.upToDate = cmp.data.behind_by === 0;
    const base = cmp.data.merge_base_commit && cmp.data.merge_base_commit.sha;
    if (base && !out.upToDate) {
      const changes = await syncGet(site, `/repos/${upstream}/compare/${base}...${encodeURIComponent(tag)}`, auth);
      if (changes.ok) {
        const scan = Scan.scanCompare(await rules(), changes.data.files || []);
        out.releaseScan = { verdict: scan.verdict, counts: scan.counts, files: (changes.data.files || []).length,
          findings: scan.findings.filter((f) => f[0] !== "LOW").slice(0, 12) };
      }
    }
  } else out.compareError = "GitHub could not compare your branch with the release (the two may not share a fork network). The workflow can still check it.";
  return out;
}

/** The outcome of one workflow run: its state, its link, and the result the workflow reported. */
async function runResult(site, repo, run, auth) {
  const out = { id: run.id, status: run.status, conclusion: run.conclusion, url: typeof run.html_url === "string" && run.html_url.startsWith(`${site.web}/`) ? run.html_url : "",
    when: run.updated_at || run.created_at || null, result: null };
  if (run.status !== "completed") return out;
  const jobs = await syncGet(site, `/repos/${repo}/actions/runs/${run.id}/jobs`, auth);
  const job = jobs.ok && jobs.data && (jobs.data.jobs || [])[0];
  const checkId = job && /\/check-runs\/(\d+)$/.exec(job.check_run_url || "");
  if (!checkId) return out;
  const notes = await syncGet(site, `/repos/${repo}/check-runs/${checkId[1]}/annotations`, auth);
  out.result = notes.ok ? Sync.parseResult(notes.data) : null;
  return out;
}

/** Builds one change as a plan: the exact requests, in words and in full. Nothing is sent until syncRun. */
async function syncPlan(msg, site) {
  const st = await syncStatus(msg, site);
  if (!st.ok) return st;
  if (!st.hasSyncToken) return { ok: false, error: `Add a token for keeping your forks up to date on ${site.id} in Settings first.` };
  if (!st.canPush) return { ok: false, error: `The token for keeping forks up to date cannot change ${st.repo}. Use a token that can write to it.` };
  const repo = st.repo;
  const steps = [];
  const summary = [];
  let display = null;
  const action = msg.action;
  if (action === "install") {
    if (st.workflow.installed && !st.workflow.ours) return { ok: false, error: `${repo} already has a file at ${Sync.WORKFLOW_PATH} that fork-scout did not write, so it was left alone.` };
    if (st.workflow.current) return { ok: false, error: "The sync workflow is already installed and up to date." };
    const text = await workflowText();
    display = text;
    const body = { message: st.workflow.installed ? "Update the fork-scout sync workflow" : "Add the fork-scout sync workflow", content: Sync.toBase64(text), branch: st.defaultBranch };
    if (st.workflow.sha) body.sha = st.workflow.sha;
    steps.push({ method: "PUT", path: `/repos/${repo}/contents/${Sync.WORKFLOW_PATH}`, body });
    summary.push(`${st.workflow.installed ? "Replaces" : "Adds"} one file, ${Sync.WORKFLOW_PATH}, on the default branch (${st.defaultBranch}) of ${repo}, as a commit made with your token. GitHub only runs workflows from the default branch.`,
      "The workflow runs only when fork-scout starts it, or once a day if you turn that on. It never changes your branch: it brings a release in on a new branch and opens (or prepares) a pull request.",
      st.isFork ? "GitHub keeps Actions switched off in new forks; if so, fork-scout offers to turn this workflow on next." : "Runs use this repository's GitHub Actions minutes (a minute or less each).");
  } else if (action === "check" || action === "update") {
    if (!st.workflow.ours) return { ok: false, error: "Set up the sync workflow first." };
    if (st.workflow.state && st.workflow.state !== "active") return { ok: false, error: "The sync workflow is switched off. Turn it on first." };
    if (!st.upstream) return { ok: false, error: "fork-scout could not tell which project this fork follows." };
    const mode = msg.mode === "replay" ? "replay" : "merge";
    const requestId = `fs-${crypto.randomUUID().slice(0, 18)}`;
    const body = { ...Sync.dispatchBody({ ref: st.defaultBranch, branch: st.branch === st.defaultBranch ? "" : st.branch, mode, dryRun: action === "check", requestId }), return_run_details: true };
    steps.push({ method: "POST", path: `/repos/${repo}/actions/workflows/${Sync.WORKFLOW_FILE}/dispatches`, body });
    const rel = st.release ? `release ${st.release.tag}` : "the newest release";
    summary.push(action === "check"
      ? `Starts the sync workflow in ${repo} to check whether ${rel} of ${st.upstream} can be brought into ${st.branch} without clashes. Nothing is pushed.`
      : `Starts the sync workflow in ${repo}. It ${mode === "merge" ? "merges" : "replays your commits on top of"} ${rel} of ${st.upstream} on a new branch, fork-scout/sync-<release>, pushes that branch and opens a pull request into ${st.branch}. ${st.branch} itself does not change until you merge that pull request.`,
      "The run takes about a minute on GitHub and uses this repository's Actions minutes.");
    return storePlan(site, repo, action, steps, summary, display, { requestId });
  } else if (action === "enable") {
    steps.push({ method: "PUT", path: `/repos/${repo}/actions/workflows/${Sync.WORKFLOW_FILE}/enable`, body: null });
    summary.push(`Turns on the fork-scout sync workflow in ${repo}'s Actions. Only this workflow is turned on.`);
  } else if (action === "auto-on" || action === "auto-off") {
    const value = action === "auto-on" ? "true" : "false";
    steps.push(st.autoExists
      ? { method: "PATCH", path: `/repos/${repo}/actions/variables/${Sync.AUTO_VARIABLE}`, body: { name: Sync.AUTO_VARIABLE, value } }
      : { method: "POST", path: `/repos/${repo}/actions/variables`, body: { name: Sync.AUTO_VARIABLE, value } });
    summary.push(action === "auto-on"
      ? `Sets the repository variable ${Sync.AUTO_VARIABLE} to true in ${repo}. Then once a day, when the original has a new release, the workflow brings it in on a new branch and opens (or prepares) a pull request. It never merges by itself.`
      : `Sets the repository variable ${Sync.AUTO_VARIABLE} to false in ${repo}, so the daily run stops doing anything.`);
  } else if (action === "open-pr") {
    const r = st.lastRun && st.lastRun.result;
    if (!r || r.status !== "branch-pushed" || !SYNC_BRANCH_RE.test(r.syncBranch)) return { ok: false, error: "There is no prepared branch waiting for a pull request." };
    const body = { title: `Bring in ${r.upstream} release ${r.tag}`, head: r.syncBranch, base: r.branch,
      body: `This brings release ${r.tag} of ${r.upstream} into ${r.branch} (mode: ${r.mode}). Nothing changes on ${r.branch} until you merge this pull request. Prepared by the fork-scout sync workflow.` };
    steps.push({ method: "POST", path: `/repos/${repo}/pulls`, body });
    summary.push(`Opens a pull request in ${repo} from the branch ${r.syncBranch} into ${r.branch}. Nothing is merged; you review and merge it on GitHub.`);
  } else return { ok: false, error: "Unknown action." };
  return storePlan(site, repo, action, steps, summary, display, {});
}

async function storePlan(site, repo, action, steps, summary, display, extra) {
  for (const s of steps) if (!Policy.isSyncWrite(s.method, s.path)) return { ok: false, error: "That request is not allowed." };
  const nonce = crypto.randomUUID();
  await chrome.storage.session.set({ [`plan:${nonce}`]: { site: site.id, repo, action, steps, t: Date.now(), extra } });
  const shown = steps.map((s) => ({ method: s.method, url: `${site.api}${s.path}`,
    body: s.body == null ? "" : JSON.stringify(s.body.content ? { ...s.body, content: "(the file shown above, base64 encoded)" } : s.body, null, 2) }));
  return { ok: true, planId: nonce, action, repo, summary, steps: shown, workflowText: display };
}

/** Sends a stored plan exactly as it was shown. A plan is used once. */
async function syncRun(msg, site) {
  const key = `plan:${msg.planId}`;
  const plan = typeof msg.planId === "string" ? (await chrome.storage.session.get(key))[key] : null;
  if (!plan || plan.site !== site.id || Date.now() - plan.t > PLAN_MS) return { ok: false, error: "That confirmation has expired. Start again to see what will be sent." };
  await chrome.storage.session.remove(key);
  let last = null;
  for (const s of plan.steps) {
    if (!Policy.isSyncWrite(s.method, s.path)) return { ok: false, error: "That request is not allowed." };
    last = await github(site, s.path, { method: s.method, body: s.body || undefined, auth: "sync", cache: false });
    if (!last.ok) return last;
  }
  const out = { ok: true, action: plan.action, repo: plan.repo };
  if (plan.action === "check" || plan.action === "update") {
    out.requestId = plan.extra.requestId;
    out.runId = last && last.data && Number.isInteger(last.data.workflow_run_id) ? last.data.workflow_run_id : null;
  }
  if (plan.action === "open-pr" && last && last.data && typeof last.data.html_url === "string" && last.data.html_url.startsWith(`${site.web}/`)) out.prUrl = last.data.html_url;
  return out;
}

/** Follows a run the page started, by its id, or by the request id in its title when GitHub did not return an id. */
async function syncRunStatus(msg, site) {
  if (!Hosts.isRepoName(msg.repo)) return { ok: false, error: "Not a repository name." };
  const tokens = await getTokens(site.id);
  const auth = tokens.sync ? "sync" : "read";
  let run = null;
  if (Number.isInteger(msg.runId)) {
    const r = await syncGet(site, `/repos/${msg.repo}/actions/runs/${msg.runId}`, auth);
    if (r.ok) run = r.data;
  } else if (typeof msg.requestId === "string") {
    const r = await syncGet(site, `/repos/${msg.repo}/actions/workflows/${Sync.WORKFLOW_FILE}/runs?event=workflow_dispatch&per_page=10`, auth);
    if (r.ok) run = Sync.findRun(r.data.workflow_runs, msg.requestId);
  }
  if (!run) return { ok: true, waiting: true }; // GitHub can take a few seconds to list a new run
  return { ok: true, run: await runResult(site, msg.repo, run, auth) };
}

// ---------------------------------------------------------------- outside services for the deeper scan (phase 2)
// OSV (known vulnerabilities in packages) and OpenSSF Scorecard (security practice ratings). The page says what it
// wants; this worker builds the address and the body itself, sends no credentials, and refuses for enterprise sites
// (company code details never leave) and for private repositories unless the user allowed it for that scan.

async function outside(msg, site) {
  if (site.id !== Hosts.GITHUB_ID) return { ok: false, error: `Outside lookups are off for ${site.id}, so details of that site's code never leave it.` };
  if (!Hosts.isRepoName(msg.repo)) return { ok: false, error: "Not a repository name." };
  const info = await github(site, `/repos/${msg.repo}`);
  if (!info.ok) return info;
  if (info.data.private && msg.allowPrivate !== true) return { ok: false, error: "This repository is private, so nothing about it is sent to outside services unless you allow it for this scan." };
  let method = "GET";
  let url;
  let body;
  if (msg.kind === "osv-batch") {
    const qs = Array.isArray(msg.queries) ? msg.queries.slice(0, 1000) : [];
    const ok = (s) => typeof s === "string" && s.length > 0 && s.length <= 214 && /^[\w@./:+~-]+$/.test(s);
    const queries = qs.filter((q) => q && q.package && ok(q.package.name) && ok(q.package.ecosystem) && ok(q.version))
      .map((q) => ({ package: { name: q.package.name, ecosystem: q.package.ecosystem }, version: q.version }));
    if (!queries.length) return { ok: true, data: { results: [] } };
    method = "POST";
    url = "https://api.osv.dev/v1/querybatch";
    body = JSON.stringify({ queries });
  } else if (msg.kind === "osv-vuln" && typeof msg.id === "string" && /^[A-Za-z0-9-]{3,60}$/.test(msg.id)) {
    url = `https://api.osv.dev/v1/vulns/${msg.id}`;
  } else if (msg.kind === "scorecard") {
    url = `https://api.securityscorecards.dev/projects/github.com/${info.data.full_name}`;
  } else return { ok: false, error: "Unknown lookup." };
  if (!Policy.isOutside(method, url)) return { ok: false, error: "That request is not allowed." };
  let res;
  try {
    res = await fetch(url, { method, body, credentials: "omit", headers: body ? { "Content-Type": "application/json" } : {} });
  } catch (e) {
    return { ok: false, error: `Could not reach ${new URL(url).host}.` };
  }
  if (res.status === 404) return { ok: false, notFound: true, error: msg.kind === "scorecard" ? "OpenSSF Scorecard has no rating for this repository yet." : "Not found." };
  if (!res.ok) return { ok: false, error: `${new URL(url).host} answered ${res.status}.` };
  try { return { ok: true, data: await res.json() }; } catch (e) { return { ok: false, error: `${new URL(url).host} sent an answer fork-scout could not read.` }; }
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
  "outside": (msg, { site }) => outside(msg, site),
  "sync-status": (msg, { site }) => syncStatus(msg, site),
  "sync-plan": (msg, { site }) => syncPlan(msg, site),
  "sync-run": (msg, { site }) => syncRun(msg, site),
  "sync-run-status": (msg, { site }) => syncRunStatus(msg, site),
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
  "watch-list", "watch-add", "watch-remove", "watch-seen", "watch-check", "watch-notify",
  "sync-status", "sync-plan", "sync-run", "sync-run-status", "outside"]);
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
