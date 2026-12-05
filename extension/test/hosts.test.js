// Sites: github.com plus enterprise sites the user adds. Tokens must only ever reach the site they belong to.
const test = require("node:test");
const assert = require("node:assert");
const H = require("../hosts.js");

const acme = { id: "acme.ghe.com", web: "https://acme.ghe.com", api: "https://acme.ghe.com/api/v3", autoOpen: false, aiAllowed: false };

test("cleanHost accepts site addresses in the forms people paste", () => {
  assert.strictEqual(H.cleanHost("Acme.GHE.com"), "acme.ghe.com");
  assert.strictEqual(H.cleanHost("https://acme.ghe.com/owner/repo?x=1"), "acme.ghe.com");
  assert.strictEqual(H.cleanHost(" github.example.com:8443 "), "github.example.com:8443");
});
test("cleanHost refuses plain http, credentials and junk", () => {
  for (const bad of ["http://acme.ghe.com", "", null, "user@evil.example", "https://user:pw@evil.example", "javascript:alert(1)", "a..b.com", "-bad.com", "no_underscores.com"]) {
    assert.strictEqual(H.cleanHost(bad), null, String(bad));
  }
});
test("defaultApi: github.com is special, enterprise sites use /api/v3", () => {
  assert.strictEqual(H.defaultApi("github.com"), "https://api.github.com");
  assert.strictEqual(H.defaultApi("acme.ghe.com"), "https://acme.ghe.com/api/v3");
});
test("cleanApi keeps the API on the site or its api. sub-site, over https", () => {
  assert.strictEqual(H.cleanApi("https://acme.ghe.com/api/v3/", "acme.ghe.com"), "https://acme.ghe.com/api/v3");
  assert.strictEqual(H.cleanApi("https://api.acme.ghe.com", "acme.ghe.com"), "https://api.acme.ghe.com");
  for (const bad of ["http://acme.ghe.com/api/v3", "https://evil.example/api/v3", "https://acme.ghe.com.evil.example/api/v3",
    "https://acme.ghe.com/api/v3?x=1", "https://u:p@acme.ghe.com/api/v3", "https://acme.ghe.com/api/v3#x", "not a url"]) {
    assert.strictEqual(H.cleanApi(bad, "acme.ghe.com"), null, bad);
  }
});
test("makeSite fills in the API address and starts with AI review and auto-open off", () => {
  const r = H.makeSite("https://acme.ghe.com/", "");
  assert.ok(r.ok);
  assert.deepStrictEqual(r.site, acme);
  assert.strictEqual(H.makeSite("github.com").ok, false);
  assert.strictEqual(H.makeSite("acme.ghe.com", "https://evil.example/api/v3").ok, false);
});
test("normalizeSites: github.com first, enterprise re-checked, a tampered API address dropped", () => {
  const out = H.normalizeSites([{ ...acme, aiAllowed: true }, { id: "github.com", autoOpen: true }, { id: "evil.example", api: "https://other.example/api" }, acme, "junk"]);
  assert.deepStrictEqual(out.map((s) => s.id), ["github.com", "acme.ghe.com"]);
  assert.strictEqual(out[0].autoOpen, true);
  assert.strictEqual(out[0].aiAllowed, true);
  assert.strictEqual(out[1].aiAllowed, true);
  assert.deepStrictEqual(H.normalizeSites(undefined).map((s) => s.id), ["github.com"]);
  assert.strictEqual(H.normalizeSites([{ id: "acme.ghe.com" }])[1].aiAllowed, false, "enterprise AI review is off unless turned on");
});
test("findByOrigin needs an exact match", () => {
  const sites = H.normalizeSites([acme]);
  assert.strictEqual(H.findByOrigin(sites, "https://acme.ghe.com").id, "acme.ghe.com");
  assert.strictEqual(H.findByOrigin(sites, "https://github.com").id, "github.com");
  for (const o of ["https://github.com.evil.example", "http://github.com", "https://evil.example", null]) assert.strictEqual(H.findByOrigin(sites, o), null, String(o));
});
test("permissionOrigins covers the pages and the API", () => {
  assert.deepStrictEqual(H.permissionOrigins(acme), ["https://acme.ghe.com/*"]);
  assert.deepStrictEqual(H.permissionOrigins({ ...acme, api: "https://api.acme.ghe.com" }), ["https://acme.ghe.com/*", "https://api.acme.ghe.com/*"]);
});
test("repoFromPath reads any page inside a repo, and skips GitHub's own pages", () => {
  assert.deepStrictEqual(H.repoFromPath("/octo/tool/issues/4"), { owner: "octo", repo: "tool" });
  assert.deepStrictEqual(H.repoFromPath("/octo/tool.git"), { owner: "octo", repo: "tool" });
  for (const p of ["/settings/profile", "/octo", "/", "/orgs/x", "/search/x", "/octo/.."]) assert.strictEqual(H.repoFromPath(p), null, p);
});
test("parseRepoInput: short names, full addresses, and unknown sites", () => {
  const sites = H.normalizeSites([acme]);
  const a = H.parseRepoInput("octo/tool", sites);
  assert.strictEqual(a.site.id, "github.com");
  assert.strictEqual(a.repo, "tool");
  const b = H.parseRepoInput("https://acme.ghe.com/platform/app/tree/main", sites);
  assert.strictEqual(b.site.id, "acme.ghe.com");
  assert.deepStrictEqual([b.owner, b.repo], ["platform", "app"]);
  assert.strictEqual(H.parseRepoInput("octo/tool", sites, "acme.ghe.com").site.id, "acme.ghe.com");
  assert.ok(H.parseRepoInput("https://other.example/a/b", sites).error);
  assert.ok(H.parseRepoInput("http://github.com/a/b", sites).error);
  assert.ok(H.parseRepoInput("", sites).error);
});
test("repoUrl builds links only from valid names", () => {
  assert.strictEqual(H.repoUrl(acme, "platform/app"), "https://acme.ghe.com/platform/app");
  for (const bad of ["../x", "a/b/c", "a", "a/..", "a/javascript:x"]) assert.strictEqual(H.repoUrl(acme, bad), null, bad);
});
