// Runs the real background.js against a fake browser to check its safety rules end to end:
// which site a request goes to, which token it carries, what a GitHub page may ask for, the answer cache,
// and that the AI preview is exactly what gets sent.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const DIR = path.join(__dirname, "..");
const EXT_URL = "chrome-extension://fakeid/";

function storageArea(initial = {}) {
  const data = structuredClone(initial);
  const pick = (keys) => {
    if (keys == null) return structuredClone(data);
    const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
    const out = {};
    for (const k of list) if (Object.hasOwn(data, k)) out[k] = structuredClone(data[k]);
    return out;
  };
  return {
    data,
    get: async (keys) => pick(keys),
    set: async (obj) => { Object.assign(data, structuredClone(obj)); },
    remove: async (keys) => { for (const k of [].concat(keys)) delete data[k]; },
    setAccessLevel: async () => {},
  };
}

function response(status, body, headers = {}) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return { status, ok: status >= 200 && status < 300, headers: { get: (k) => h[k.toLowerCase()] ?? null }, json: async () => structuredClone(body) };
}

/** Loads background.js with fresh fake storage. `route(url, init)` answers network requests. */
function boot({ local = {}, route }) {
  const calls = [];
  let listener = null;
  const chrome = {
    runtime: { id: "fakeid", getURL: (p) => EXT_URL + p, onMessage: { addListener: (f) => (listener = f) },
      onInstalled: { addListener() {} }, onStartup: { addListener() {} }, openOptionsPage: async () => {} },
    storage: { local: storageArea(local), session: storageArea() },
    action: { onClicked: { addListener() {} }, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {}, setTitle: async () => {} },
    alarms: { get: async () => null, create: async () => {}, onAlarm: { addListener() {} } },
    notifications: { create() {}, clear() {}, onClicked: { addListener() {} } },
    permissions: { contains: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
    scripting: { getRegisteredContentScripts: async () => [], unregisterContentScripts: async () => {}, registerContentScripts: async () => {} },
    tabs: { create: async () => {} },
  };
  const fetch = async (url, init = {}) => {
    if (url.startsWith(EXT_URL)) return response(200, JSON.parse(fs.readFileSync(path.join(DIR, url.slice(EXT_URL.length)), "utf8")));
    calls.push({ url, init });
    return route(url, init);
  };
  const ctx = { chrome, fetch, console, URL, URLSearchParams, crypto: globalThis.crypto, structuredClone, setTimeout, clearTimeout, atob, TextDecoder };
  ctx.self = ctx;
  ctx.importScripts = (...files) => { for (const f of files) vm.runInContext(fs.readFileSync(path.join(DIR, f), "utf8"), ctx, { filename: f }); };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(DIR, "background.js"), "utf8"), ctx, { filename: "background.js" });
  const call = (msg, sender) => new Promise((resolve) => {
    const async = listener(msg, { id: "fakeid", ...sender }, resolve);
    if (async === false) resolve(undefined);
  });
  return { call, calls, chrome, ctx };
}

const ghPage = { url: "https://github.com/octo/tool", origin: "https://github.com" };
const acmePage = { url: "https://acme.ghe.com/team/app", origin: "https://acme.ghe.com" };
const ownPage = { url: `${EXT_URL}results.html`, origin: "chrome-extension://fakeid" };
const acme = { id: "acme.ghe.com", web: "https://acme.ghe.com", api: "https://acme.ghe.com/api/v3", autoOpen: true, aiAllowed: false };
const settings = { sites: [{ id: "github.com" }, acme], tokens: { "github.com": { read: "GH_READ", write: "GH_WRITE" }, "acme.ghe.com": { read: "ACME_READ", write: "ACME_WRITE" } }, anthropicKey: "sk-test" };
const okRoute = () => response(200, { default_branch: "main" }, { "x-ratelimit-remaining": "4999", etag: '"e1"' });

test("a GitHub page's request goes to that page's own site, whatever site it names", async () => {
  const b = boot({ local: settings, route: okRoute });
  const r = await b.call({ type: "github-get", site: "acme.ghe.com", path: "/repos/octo/tool" }, ghPage);
  assert.ok(r.ok);
  assert.strictEqual(b.calls[0].url, "https://api.github.com/repos/octo/tool");
  assert.strictEqual(b.calls[0].init.headers.Authorization, "Bearer GH_READ");
});

test("an enterprise page's request goes to its API with its own token", async () => {
  const b = boot({ local: settings, route: okRoute });
  await b.call({ type: "github-get", path: "/repos/team/app" }, acmePage);
  assert.strictEqual(b.calls[0].url, "https://acme.ghe.com/api/v3/repos/team/app");
  assert.strictEqual(b.calls[0].init.headers.Authorization, "Bearer ACME_READ");
});

test("the extension's own pages may name a site from the list, and nothing else", async () => {
  const b = boot({ local: settings, route: okRoute });
  await b.call({ type: "github-get", site: "acme.ghe.com", path: "/repos/team/app" }, ownPage);
  assert.strictEqual(b.calls[0].url, "https://acme.ghe.com/api/v3/repos/team/app");
  const bad = await b.call({ type: "github-get", site: "evil.example", path: "/repos/a/b" }, ownPage);
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(b.calls.length, 1);
});

test("a page on a site that is not set up gets nothing", async () => {
  const b = boot({ local: settings, route: okRoute });
  const r = await b.call({ type: "github-get", path: "/repos/a/b" }, { url: "https://other.example/a/b", origin: "https://other.example" });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(b.calls.length, 0);
});

test("GitHub pages cannot fork, run the AI, read the write token's account, search, or read READMEs", async () => {
  const b = boot({ local: settings, route: okRoute });
  for (const type of ["fork-create", "ai-preview", "ai-review", "whoami", "capabilities", "watch-add", "settings-changed"]) {
    const r = await b.call({ type, fork: "a/b" }, ghPage);
    assert.strictEqual(r.ok, false, type);
  }
  for (const p of ["/search/repositories?q=x", "/repos/a/b/readme", "/user"]) {
    assert.strictEqual((await b.call({ type: "github-get", path: p }, ghPage)).ok, false, p);
  }
  assert.strictEqual(b.calls.length, 0);
  assert.ok((await b.call({ type: "github-get", site: "github.com", path: "/search/repositories?q=x" }, ownPage)).ok);
});

test("answers are remembered: the same read twice costs one request", async () => {
  const b = boot({ local: settings, route: okRoute });
  await b.call({ type: "github-get", path: "/repos/octo/tool" }, ghPage);
  const second = await b.call({ type: "github-get", path: "/repos/octo/tool" }, ghPage);
  assert.ok(second.cached);
  assert.strictEqual(b.calls.length, 1);
  const refreshed = await b.call({ type: "github-get", path: "/repos/octo/tool", refresh: true }, ghPage);
  assert.strictEqual(b.calls.length, 2);
  assert.strictEqual(b.calls[1].init.headers["If-None-Match"], '"e1"', "Refresh still lets GitHub answer 'unchanged'");
  assert.ok(refreshed.ok);
});

test("Save in Settings keeps remembered answers; a different token never sees another token's answers", async () => {
  const b = boot({ local: settings, route: okRoute });
  await b.call({ type: "github-get", path: "/repos/octo/tool" }, ghPage);
  await b.call({ type: "settings-changed" }, { url: `${EXT_URL}options.html` });
  assert.ok((await b.call({ type: "github-get", path: "/repos/octo/tool" }, ghPage)).cached, "a plain Save does not cost requests");
  b.chrome.storage.local.data.tokens["github.com"].read = "NEW_READ";
  const after = await b.call({ type: "github-get", path: "/repos/octo/tool" }, ghPage);
  assert.ok(!after.cached);
  assert.strictEqual(b.calls.at(-1).init.headers.Authorization, "Bearer NEW_READ");
});

test("the panel is told when a scan would come from remembered answers", async () => {
  const b = boot({ local: settings, route: (url) => (url.includes("/forks") ? response(200, []) : okRoute()) });
  const before = await b.call({ type: "panel-config", repo: "octo/tool" }, ghPage);
  assert.strictEqual(before.cachedFresh, false);
  await b.call({ type: "github-get", path: "/repos/octo/tool" }, ghPage);
  await b.call({ type: "github-get", path: "/repos/octo/tool/forks?sort=stargazers&per_page=100" }, ghPage);
  const after = await b.call({ type: "panel-config", repo: "octo/tool" }, ghPage);
  assert.strictEqual(after.cachedFresh, true);
  assert.strictEqual(after.rate.remaining, 4999);
});

test("an enterprise site with no token is explained, not failed silently", async () => {
  const b = boot({ local: { sites: settings.sites, tokens: {} }, route: () => response(401, { message: "Must authenticate" }) });
  const cfg = await b.call({ type: "panel-config" }, acmePage);
  assert.strictEqual(cfg.needsToken, true);
  assert.strictEqual(cfg.autoOpen, true);
  const r = await b.call({ type: "github-get", path: "/repos/team/app" }, acmePage);
  assert.match(r.error, /needs a token/);
});

const cmp = { ahead_by: 1, behind_by: 0, titles: ["Add x"], fileListCut: false, files: [{ filename: "a.py", status: "added", changes: 1, patch: "@@\n+print(1)" }] };
const scan = { verdict: "NO RED FLAGS", counts: { HIGH: 0, MEDIUM: 0, LOW: 0 }, findings: [], domains: {} };

test("AI review: the preview is exactly what is sent, and it is sent once", async () => {
  const reply = { stop_reason: "end_turn", model: "claude-opus-5-5", content: [{ type: "text", text: JSON.stringify({ summary: "s", why_better: "", catch: "", verdict: "clear", concerns: [] }) }] };
  const b = boot({ local: settings, route: (url) => (url.startsWith("https://api.anthropic.com") ? response(200, reply) : okRoute()) });
  const p = await b.call({ type: "ai-preview", site: "github.com", fork: "alice/tool", upstream: "octo/tool", cmp, scan, fingerprint: "fp" }, ownPage);
  assert.ok(p.ok);
  assert.strictEqual(b.calls.length, 0, "nothing is sent by the preview");
  const r = await b.call({ type: "ai-review", site: "github.com", fork: "alice/tool", previewId: p.previewId }, ownPage);
  assert.ok(r.ok, r.error);
  assert.strictEqual(b.calls.length, 1);
  const sent = JSON.parse(b.calls[0].init.body);
  assert.strictEqual(sent.messages[0].content, p.text);
  assert.strictEqual(sent.system, p.system);
  assert.strictEqual(sent.model, p.model);
  assert.strictEqual(b.calls[0].init.body.length, p.chars);
  const again = await b.call({ type: "ai-review", site: "github.com", fork: "alice/tool", previewId: p.previewId }, ownPage);
  assert.strictEqual(again.ok, false, "a preview is used once");
  const forged = await b.call({ type: "ai-review", site: "github.com", fork: "alice/tool", previewId: "made-up" }, ownPage);
  assert.strictEqual(forged.ok, false);
});

test("AI review is refused for an enterprise site unless it was turned on for that site", async () => {
  const b = boot({ local: settings, route: okRoute });
  const p = await b.call({ type: "ai-preview", site: "acme.ghe.com", fork: "team/app", upstream: "team/orig", cmp, scan, fingerprint: "fp" }, ownPage);
  assert.strictEqual(p.ok, false);
  assert.match(p.error, /turned off for acme\.ghe\.com/);
});

test("forking uses the write token of the chosen site and re-checks the fork first", async () => {
  const b = boot({ local: settings, route: (url, init) => {
    if (init.method === "POST") return response(202, { full_name: "me/app", html_url: "https://acme.ghe.com/me/app" });
    if (url.endsWith("/repos/team/app")) return response(200, { default_branch: "main", owner: { login: "team" }, parent: { full_name: "orig/app" } });
    if (url.endsWith("/repos/orig/app")) return response(200, { default_branch: "main" });
    if (url.includes("/compare/")) return response(200, cmp);
    return response(404, {});
  } });
  const fp = require("../scanlib.js").fingerprint(cmp);
  const r = await b.call({ type: "fork-create", site: "acme.ghe.com", fork: "team/app", shownFingerprint: fp, accept: false, ai: null }, ownPage);
  assert.ok(r.ok, r.error);
  const post = b.calls.find((c) => c.init.method === "POST");
  assert.strictEqual(post.url, "https://acme.ghe.com/api/v3/repos/team/app/forks");
  assert.strictEqual(post.init.headers.Authorization, "Bearer ACME_WRITE");
  assert.deepStrictEqual(JSON.parse(post.init.body), { default_branch_only: true });
  assert.strictEqual(r.url, "https://acme.ghe.com/me/app");
  const reads = b.calls.filter((c) => c.init.method !== "POST");
  assert.ok(reads.every((c) => c.init.headers.Authorization === "Bearer ACME_READ"), "reads use the reading token");
});

test("release alerts: adding a watch on a fork watches its original", async () => {
  const b = boot({ local: settings, route: (url) => {
    if (url.endsWith("/repos/me/macArmyKnife")) return response(200, { full_name: "me/macArmyKnife", parent: { full_name: "orig/Vorssaint" } });
    if (url.endsWith("/repos/orig/Vorssaint/releases/latest")) return response(200, { tag_name: "v2.0", name: "2.0", html_url: "https://github.com/orig/Vorssaint/releases/tag/v2.0" }, { etag: '"r1"' });
    return response(404, {});
  } });
  const r = await b.call({ type: "watch-add", site: "github.com", repo: "me/macArmyKnife" }, ownPage);
  assert.ok(r.ok, r.error);
  assert.strictEqual(r.upstream, "orig/Vorssaint");
  const w = b.chrome.storage.local.data.watches[0];
  assert.deepStrictEqual([w.lastTag, w.unseen, w.etag], ["v2.0", false, '"r1"']);
});

test("tokens saved by version 0.2 are copied into the per-site layout once, and kept for going back", async () => {
  const b = boot({ local: { githubToken: "OLD_READ", githubWriteToken: "OLD_WRITE" }, route: okRoute });
  await vm.runInContext("migrate()", b.ctx); // what the install and update event runs
  const data = b.chrome.storage.local.data;
  assert.deepStrictEqual(data.tokens["github.com"], { read: "OLD_READ", write: "OLD_WRITE" });
  assert.strictEqual(data.githubToken, "OLD_READ", "0.2 still finds its token if rolled back");
  assert.deepStrictEqual(data.sites.map((s) => s.id), ["github.com"]);
  await b.call({ type: "github-get", path: "/repos/octo/tool" }, ghPage);
  assert.strictEqual(b.calls[0].init.headers.Authorization, "Bearer OLD_READ");
  // A token removed later in Settings never comes back on the next update.
  data.tokens["github.com"] = { read: "", write: "OLD_WRITE" };
  await vm.runInContext("migrate()", b.ctx);
  assert.strictEqual(b.chrome.storage.local.data.tokens["github.com"].read, "");
});
